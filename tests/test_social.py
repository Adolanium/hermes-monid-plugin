"""Free runs and the social reads. A stand-in ``monid`` executable answers; nothing calls Monid."""

import importlib.util
import json
import os
import stat
import sys
import tempfile
import time
import unittest
from contextvars import ContextVar
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, ROOT / file)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


core = load("monid_core_for_social", "core.py")
social = load("monid_social_under_test", "social.py")

FREE = {"type": "PER_CALL", "amount": {"value": 0, "currency": "USD"}}
LIMITS = "50/hour, 200/day shared by the instagram, youtube, tiktok, x, reddit and linkedin tools; 300/day shared by every sft endpoint."

# A stand-in for the monid CLI. It answers from state.json beside it and writes down what it was
# asked, so a test can say what was run and what never was.
FAKE = r'''#!{python}
import json, sys
from pathlib import Path
here = Path(__file__).resolve().parent
state = json.loads((here / "state.json").read_text())
args = [a for a in sys.argv[1:] if a != "--json"]
with open(here / "calls.jsonl", "a") as log:
    log.write(json.dumps(args) + "\n")
def flag(name):
    return args[args.index(name) + 1] if name in args else None
if args[:1] == ["inspect"]:
    found = state["inspect"].get(flag("-e"))
    if found is None:
        print(json.dumps({{"error": {{"code": "NOT_FOUND", "message": "No such endpoint."}}}})); sys.exit(1)
    print(json.dumps(found))
elif args[:1] == ["run"]:
    answer = state["run"].get(flag("-e")) or state["run"]["*"]
    if answer.get("stderr"):
        sys.stderr.write(answer["stderr"] + "\n")
    if "stdout" in answer:
        print(json.dumps(answer["stdout"]))
    sys.exit(answer.get("exit", 0))
elif args[:2] == ["runs", "get"]:
    print(json.dumps(state["runs"][flag("-r")]))
else:
    sys.exit(2)
'''


def detail(endpoint, props, required=(), price=FREE):
    return {"provider": "sft", "providerName": "Simple Free Tools", "endpoint": endpoint, "price": price,
            "offer": {"label": "Free tier", "limits": LIMITS},
            "input": {"body": {"type": "object", "properties": props, "required": list(required)}}}


def run_doc(endpoint, output=None, http=200, status="COMPLETED", run_id="run_abcdefgh01", cost=0, error=None):
    return {"runId": run_id, "provider": "sft", "endpoint": endpoint, "status": status, "output": output,
            "cost": {"value": cost, "currency": "USD"},
            "providerResponse": {"httpStatus": http, "data": output, "error": error}}


SEARCH = "/free/reddit/search"
SEARCH_DETAIL = detail(SEARCH, {"query": {"type": "string"}, "limit": {"type": "integer", "maximum": 25}}, ["query"])


class WithFakeCli(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.bin = Path(self.home.name) / "bin"
        self.bin.mkdir()
        exe = self.bin / "monid"
        exe.write_text(FAKE.format(python=sys.executable))
        exe.chmod(exe.stat().st_mode | stat.S_IEXEC)
        self.saved = os.environ.get("MONID_CLI")
        core.use_data_dir(lambda: Path(self.home.name) / "plugin-data" / "hermes-monid")
        os.environ["MONID_CLI"] = str(exe)
        self.addCleanup(self.restore)
        core._cache.clear()
        social._done.clear()
        self.state({SEARCH: SEARCH_DETAIL}, {})

    def restore(self):
        if self.saved is None:
            os.environ.pop("MONID_CLI", None)
        else:
            os.environ["MONID_CLI"] = self.saved
        core._cache.clear()

    def state(self, inspect=None, run=None, runs=None):
        current = json.loads((self.bin / "state.json").read_text()) if (self.bin / "state.json").exists() else {}
        for key, value in (("inspect", inspect), ("run", run), ("runs", runs)):
            if value is not None:
                current[key] = value
        current.setdefault("runs", {})
        (self.bin / "state.json").write_text(json.dumps(current))
        core._cache.clear()

    def calls(self, verb=None):
        log = self.bin / "calls.jsonl"
        rows = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
        return [row for row in rows if verb is None or row[0] == verb]


class FreePrices(unittest.TestCase):
    def test_only_nothing_per_call_is_free(self):
        self.assertTrue(core.is_free(FREE))
        self.assertTrue(core.is_free({"type": "PER_CALL", "amount": {"value": 0.0, "currency": "USD"}}))
        for price in (None, {}, "free", {"type": "PER_CALL"},
                      {"type": "PER_CALL", "amount": {"value": 0.0001, "currency": "USD"}},
                      {"type": "PER_RESULT", "amount": {"value": 0, "currency": "USD"}},
                      {"type": "PER_CALL", "amount": {"value": 0, "currency": "USD"}, "flatFee": {"value": 0.01}},
                      {"type": "PER_CALL", "amount": {"value": 0, "currency": "USD"}, "tiers": [{"label": "x"}]},
                      {"type": "TIERED", "amount": {"value": 0, "currency": "USD"}}):
            self.assertFalse(core.is_free(price), price)


class FreeRuns(WithFakeCli):
    def test_a_free_tool_runs_and_the_run_comes_back(self):
        self.state(run={"*": {"stdout": run_doc(SEARCH, {"posts": []})}})
        run = core.run_free("sft", SEARCH, {"body": {"query": "ramen"}})
        self.assertEqual(run["status"], "COMPLETED")
        sent = self.calls("run")[0]
        self.assertEqual(sent[:5], ["run", "-p", "sft", "-e", SEARCH])
        self.assertEqual(json.loads(sent[sent.index("-i") + 1]), {"query": "ramen"})
        self.assertNotIn("-w", sent)

    def test_a_tool_with_a_price_is_never_started(self):
        paid = {"type": "PER_CALL", "amount": {"value": 0.002, "currency": "USD"}}
        self.state(inspect={SEARCH: {**SEARCH_DETAIL, "price": paid}},
                   run={"*": {"stdout": run_doc(SEARCH, {"posts": []}, cost=0.002)}})
        with self.assertRaises(core.MonidError) as caught:
            core.run_free("sft", SEARCH, {"body": {"query": "ramen"}})
        self.assertEqual(caught.exception.code, "NOT_FREE")
        self.assertEqual(self.calls("run"), [])

    def test_a_tool_monid_does_not_know_is_never_started(self):
        with self.assertRaises(core.MonidError):
            core.run_free("sft", "/free/nothing/here", {"body": {"query": "x"}})
        self.assertEqual(self.calls("run"), [])

    def test_nothing_matched_is_a_result_not_a_failure(self):
        self.state(run={"*": {"stdout": run_doc(SEARCH, None, http=404, error={"message": "No posts matched."}), "exit": 1}})
        run = core.run_free("sft", SEARCH, {"body": {"query": "zzzz"}})
        self.assertEqual(run["providerResponse"]["httpStatus"], 404)

    def test_the_limit_comes_back_as_its_own_error(self):
        self.state(run={"*": {"stdout": {"error": {"code": "RATE_LIMITED", "message": "Rate limited on sft /free/reddit/search. Retry after 37s."}}, "exit": 1}})
        with self.assertRaises(core.MonidError) as caught:
            core.run_free("sft", SEARCH, {"body": {"query": "ramen"}})
        self.assertEqual(caught.exception.code, "RATE_LIMITED")

    def test_no_key_is_said_plainly(self):
        self.state(run={"*": {"stderr": "No active API key. Run monid keys add.", "exit": 1}})
        with self.assertRaises(core.MonidError) as caught:
            core.run_free("sft", SEARCH, {"body": {"query": "ramen"}})
        self.assertEqual(caught.exception.code, "NO_KEY")

    def test_a_charge_on_a_free_run_pauses_free_runs(self):
        self.state(run={"*": {"stdout": run_doc(SEARCH, {"posts": []}, cost=0.01)}})
        core.run_free("sft", SEARCH, {"body": {"query": "ramen"}})
        self.assertEqual(core.free_paused()["charge"], 0.01)
        with self.assertRaises(core.MonidError) as caught:
            core.run_free("sft", SEARCH, {"body": {"query": "ramen"}})
        self.assertEqual(caught.exception.code, "FREE_PAUSED")
        self.assertEqual(len(self.calls("run")), 1)
        core.free_resume()
        self.assertIsNone(core.free_paused())

    def test_a_charge_reported_under_billing_counts_too(self):
        self.assertEqual(core.run_charge({"billing": {"reportedCost": {"value": 0.5, "currency": "USD"}}}), 0.5)
        self.assertEqual(core.run_charge({"cost": {"value": 0, "currency": "USD"}}), 0.0)
        self.assertIsNone(core.run_charge({"cost": {"value": True}}))

    def test_an_input_too_long_is_refused(self):
        with self.assertRaises(core.MonidError) as caught:
            core.run_free("sft", SEARCH, {"body": {"query": "x" * 5000}})
        self.assertEqual(caught.exception.code, "BAD_INPUT")
        self.assertEqual(self.calls("run"), [])


class Inputs(unittest.TestCase):
    def build(self, props, platform, action, params, required=()):
        return social.build_input(core, detail("/x", props, required), platform, action, params)

    def test_a_search_goes_in_the_query_field_and_the_limit_is_capped(self):
        out = self.build({"query": {"type": "string"}, "limit": {"type": "integer", "maximum": 25}}, "reddit", "search",
                         {"query": " ramen ", "limit": 40}, ["query"])
        self.assertEqual(out, {"body": {"query": "ramen", "limit": 25}})

    def test_other_names_for_the_same_things_work(self):
        out = self.build({"keyword": {"type": "string"}, "maxResults": {"type": "integer"}}, "tiktok", "search",
                         {"query": "ramen", "limit": 10})
        self.assertEqual(out, {"body": {"keyword": "ramen", "maxResults": 10}})
        out = self.build({"keywords": {"type": "array", "items": {"type": "string"}}}, "tiktok", "search", {"query": "ramen"})
        self.assertEqual(out, {"body": {"keywords": ["ramen"]}})

    def test_a_handle_is_cleaned_however_it_was_typed(self):
        for typed in ("@mkbhd", "mkbhd", "https://www.youtube.com/@mkbhd", "https://www.tiktok.com/@mkbhd/video/123"):
            self.assertEqual(social.handle_of(typed), "mkbhd", typed)
        for typed in ("r/LocalLLaMA", "/r/LocalLLaMA/", "https://www.reddit.com/r/LocalLLaMA/comments/abc/x/"):
            self.assertEqual(social.handle_of(typed), "LocalLLaMA", typed)
        self.assertEqual(social.handle_of("u/spez"), "spez")

    def test_a_handle_goes_where_the_tool_wants_it(self):
        self.assertEqual(self.build({"subreddit": {"type": "string"}}, "reddit", "posts", {"handle": "r/LocalLLaMA"}),
                         {"body": {"subreddit": "LocalLLaMA"}})
        self.assertEqual(self.build({"handle": {"type": "string", "description": "e.g. @mkbhd"}}, "youtube", "profile",
                                    {"handle": "mkbhd"}), {"body": {"handle": "@mkbhd"}})
        self.assertEqual(self.build({"url": {"type": "string"}}, "tiktok", "profile", {"handle": "@khaby.lame"}),
                         {"body": {"url": "https://www.tiktok.com/@khaby.lame"}})

    def test_a_post_is_named_by_id_or_by_link_as_the_field_asks(self):
        link = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        self.assertEqual(self.build({"video": {"type": "string"}, "language": {"type": "string"}}, "youtube", "transcript",
                                    {"url": link, "language": "en"}), {"body": {"video": "dQw4w9WgXcQ", "language": "en"}})
        self.assertEqual(self.build({"url": {"type": "string"}}, "youtube", "transcript", {"id": "dQw4w9WgXcQ"}),
                         {"body": {"url": link}})
        self.assertEqual(self.build({"post": {"type": "string"}, "limit": {"type": "integer"}}, "reddit", "comments",
                                    {"url": "https://www.reddit.com/r/x/comments/1abcd2/title/", "limit": 40}),
                         {"body": {"post": "1abcd2", "limit": 40}})
        self.assertEqual(self.build({"video": {"type": "string"}}, "tiktok", "transcript",
                                    {"url": "https://www.tiktok.com/@a/video/7300000000000000000"}),
                         {"body": {"video": "7300000000000000000"}})

    def test_ids_are_found_in_every_kind_of_link(self):
        self.assertEqual(social.post_id_of("youtube", "https://youtu.be/dQw4w9WgXcQ?t=3"), "dQw4w9WgXcQ")
        self.assertEqual(social.post_id_of("youtube", "https://www.youtube.com/shorts/abcDEF12345"), "abcDEF12345")
        self.assertEqual(social.post_id_of("instagram", "https://www.instagram.com/reel/Cxyz_12/"), "Cxyz_12")
        self.assertIsNone(social.post_id_of("tiktok", "https://www.tiktok.com/@a"))

    def test_a_required_field_takes_its_default_or_stops_the_call(self):
        out = self.build({"query": {"type": "string"}, "sort": {"type": "string", "enum": ["relevance", "new"]}},
                         "reddit", "search", {"query": "ramen"}, ["query", "sort"])
        self.assertEqual(out, {"body": {"query": "ramen", "sort": "relevance"}})
        with self.assertRaises(core.MonidError) as caught:
            self.build({"query": {"type": "string"}, "token": {"type": "string"}}, "reddit", "search",
                       {"query": "ramen"}, ["query", "token"])
        self.assertEqual(caught.exception.code, "SCHEMA")

    def test_a_required_language_or_limit_gets_a_plain_value(self):
        out = self.build({"video": {"type": "string"}, "language": {"type": "string"}, "limit": {"type": "integer", "maximum": 10}},
                         "youtube", "transcript", {"id": "dQw4w9WgXcQ"}, ["video", "language", "limit"])
        self.assertEqual(out, {"body": {"video": "dQw4w9WgXcQ", "language": "en", "limit": 10}})

    def test_a_tool_that_changed_shape_is_said_so(self):
        with self.assertRaises(core.MonidError) as caught:
            self.build({"startDate": {"type": "string"}, "endDate": {"type": "string"}}, "reddit", "search", {"query": "ramen"})
        self.assertEqual(caught.exception.code, "SCHEMA")
        self.assertIn("startDate", caught.exception.message)

    def test_nothing_to_send_is_a_plain_question(self):
        with self.assertRaises(core.MonidError) as caught:
            self.build({"query": {"type": "string"}}, "reddit", "search", {"query": "  "})
        self.assertEqual(caught.exception.code, "BAD_INPUT")

    def test_a_language_the_tool_does_not_list_is_left_out(self):
        out = self.build({"video": {"type": "string"}, "language": {"type": "string", "enum": ["en", "es"]}}, "youtube",
                         "transcript", {"id": "dQw4w9WgXcQ", "language": "xx"})
        self.assertEqual(out, {"body": {"video": "dQw4w9WgXcQ"}})

    def test_query_parameters_are_sent_as_query_parameters(self):
        spec = {"provider": "sft", "endpoint": "/x", "input": {"queryParams": {"properties": {"q": {"type": "string"}}}}}
        self.assertEqual(social.build_input(core, spec, "reddit", "search", {"query": "ramen"}), {"queryParams": {"q": "ramen"}})


NOW = 1_800_000_000.0


def post(index, views, **extra):
    return {"id": f"v{index}", "url": f"https://www.youtube.com/watch?v=v{index}", "title": f"Video {index}",
            "author": "chan" if index % 2 else "other", "channel": "Chan" if index % 2 else "Other", "views": views,
            "likes": views // 20, "comments": views // 200,
            "postedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW - index * 86400)), **extra}


class Shapes(unittest.TestCase):
    def test_posts_are_found_under_any_wrapper(self):
        rows = [post(i, 1000) for i in range(3)]
        for output in ({"videos": rows}, {"data": {"items": rows}}, rows, {"result": {"anything": rows}}):
            out = social.shape("youtube", "search", run_doc("/free/youtube/search", output), NOW)
            self.assertEqual(len(out["items"]), 3, output)
            self.assertFalse(out["empty"])

    def test_a_post_far_above_the_rest_is_marked(self):
        rows = [post(i, 1000) for i in range(6)] + [post(9, 50000)]
        out = social.shape("youtube", "search", run_doc("/free/youtube/search", {"videos": rows}), NOW)
        lifted = [item for item in out["items"] if item.get("lift")]
        self.assertEqual([(item["id"], item["lift"]) for item in lifted], [("v9", 50.0)])
        self.assertEqual(out["stats"]["breakouts"], 1)
        self.assertEqual(out["stats"]["typical"], 1000)
        self.assertEqual(out["stats"]["views"], 56000)
        self.assertEqual(out["stats"]["creators"][0]["name"], "chan")
        self.assertEqual(out["stats"]["fresh"], 6)   # the breakout is nine days old

    def test_reddit_is_ranked_by_its_score(self):
        rows = [{"id": str(i), "url": f"https://www.reddit.com/r/a/comments/{i}/", "title": "t", "subreddit": "ramen",
                 "author": "u", "likes": 10 * (i + 1), "comments": i} for i in range(5)]
        out = social.shape("reddit", "search", run_doc(SEARCH, {"posts": rows}), NOW)
        self.assertEqual(out["stats"]["metric"], "likes")
        self.assertEqual(out["stats"]["communities"][0], {**out["stats"]["communities"][0], "name": "ramen", "posts": 5})

    def test_votes_that_did_not_come_back_are_unknown_not_zero(self):
        # Seen live: Reddit's free search sometimes answers with null likes, comments and dates.
        rows = [{"id": str(i), "url": f"https://www.reddit.com/r/a/comments/{i}/", "title": "t", "subreddit": "ramen",
                 "author": {"handle": "u", "displayName": None}, "likes": None, "comments": None, "postedAt": None}
                for i in range(6)]
        out = social.shape("reddit", "search", run_doc(SEARCH, {"posts": rows}), NOW)
        self.assertEqual(out["stats"]["posts"], 6)
        self.assertIsNone(out["stats"]["likes"])
        self.assertIsNone(out["stats"]["comments"])
        self.assertIsNone(out["stats"]["typical"])
        self.assertIsNone(out["stats"]["creators"][0]["reach"])
        self.assertEqual(out["stats"]["breakouts"], 0)
        self.assertTrue(all("likes" not in item for item in out["items"]))

        rows[2]["likes"] = 0
        rows[4]["likes"] = 7
        out = social.shape("reddit", "search", run_doc(SEARCH, {"posts": rows}), NOW)
        self.assertEqual(out["stats"]["likes"], 7)
        self.assertEqual(out["stats"]["creators"][0]["reach"], 7)

    def test_what_strangers_wrote_is_cut_down_to_plain_values(self):
        row = {"id": "1", "url": "javascript:alert(1)", "title": "Hi‮ there\x00", "text": "x" * 5000,
               "author": {"handle": "@someone"}, "likes": "12", "views": -5, "comments": True,
               "thumbnailUrl": "http://insecure.example/x.jpg", "postedAt": 1_700_000_000, "hashtags": ["#Ramen", 4]}
        item = social.post_row(row, "tiktok")
        self.assertNotIn("url", item)
        self.assertNotIn("image", item)
        self.assertEqual(item["title"], "Hi there")
        self.assertEqual(len(item["text"]), 601)
        self.assertEqual(item["author"], "someone")
        self.assertEqual(item["likes"], 12)
        self.assertNotIn("views", item)
        self.assertNotIn("comments", item)
        self.assertEqual(item["at"], 1_700_000_000_000)
        self.assertEqual(item["tags"], ["ramen", "4"])

    def test_a_lookup_name_is_only_a_handle_or_a_channel_id(self):
        self.assertEqual(social.post_row({"title": "t", "author": "@mkbhd"}, "youtube")["handle"], "mkbhd")
        self.assertEqual(social.post_row({"title": "t", "author": "Marques Brownlee",
                                          "channelId": "UCBJycsmduvYEL83R_U4JriQ"}, "youtube")["handle"], "UCBJycsmduvYEL83R_U4JriQ")
        self.assertNotIn("handle", social.post_row({"title": "t", "author": "Marques Brownlee"}, "youtube"))

    def test_tags_are_read_from_the_caption_when_none_are_listed(self):
        item = social.post_row({"url": "https://www.tiktok.com/@a/video/1", "text": "Best #ramen in #Tokyo #ramen"}, "tiktok")
        self.assertEqual(item["tags"], ["ramen", "tokyo", "ramen"])

    def test_nothing_matched_is_empty_not_an_error(self):
        out = social.shape("reddit", "search", run_doc(SEARCH, None, http=404, error={"message": "No posts matched."}), NOW)
        self.assertTrue(out["empty"])
        self.assertIsNone(out["error"])
        self.assertEqual(out["note"], "No posts matched.")

    def test_the_limit_and_other_failures_are_errors(self):
        out = social.shape("reddit", "search", run_doc(SEARCH, None, http=429), NOW)
        self.assertEqual(out["error"]["code"], "RATE_LIMITED")
        out = social.shape("reddit", "search", run_doc(SEARCH, None, http=502, error="Bad gateway"), NOW)
        self.assertEqual(out["error"], {"code": "PROVIDER", "message": "Bad gateway"})
        out = social.shape("reddit", "search", run_doc(SEARCH, None, http=None, status="TIMED_OUT"), NOW)
        self.assertEqual(out["error"]["code"], "TIMED_OUT")

    def test_a_profile(self):
        output = {"handle": "@mkbhd", "displayName": "Marques Brownlee", "followers": 19_000_000, "posts": 1600,
                  "verified": True, "avatarUrl": "https://yt3.example/a.jpg", "url": "https://www.youtube.com/@mkbhd"}
        out = social.shape("youtube", "profile", run_doc("/free/youtube/channel", {"channel": output}), NOW)
        self.assertEqual(out["profile"]["handle"], "mkbhd")
        self.assertEqual(out["profile"]["followers"], 19_000_000)
        self.assertTrue(out["profile"]["verified"])

    def test_a_transcript_gives_its_opening(self):
        segments = [{"startMs": 0, "durationMs": 2500, "text": "Stop scrolling."},
                    {"startMs": 2500, "durationMs": 3000, "text": "This bowl of ramen costs one dollar."},
                    {"startMs": 6500, "durationMs": 3000, "text": "And it is the best I have had."},
                    {"startMs": 9500, "durationMs": 2000, "text": "Here is why."}]
        out = social.shape("youtube", "transcript", run_doc("/free/youtube/transcript",
                           {"videoId": "abc", "language": "en", "text": " ".join(s["text"] for s in segments),
                            "segments": segments}), NOW)
        script = out["transcript"]
        self.assertEqual(script["opening"], "Stop scrolling. This bowl of ramen costs one dollar.")
        self.assertEqual(script["hook"], "command")
        self.assertEqual(script["seconds"], 12)
        self.assertEqual(script["words"], 20)

    def test_a_transcript_with_no_timing_opens_on_its_first_sentences(self):
        out = social.shape("tiktok", "transcript", run_doc("/free/tiktok/transcript",
                           {"videoId": "1", "text": "Why does nobody talk about this? I tried it for a week. It worked."}), NOW)
        self.assertEqual(out["transcript"]["opening"], "Why does nobody talk about this? I tried it for a week.")
        self.assertEqual(out["transcript"]["hook"], "question")

    def test_openings_are_sorted_by_how_they_start(self):
        for opening, kind in (("How do you make ramen at home?", "question"), ("3 mistakes that ruin your broth", "number"),
                              ("Don't buy this pot.", "command"), ("I quit my job to make noodles.", "story"),
                              ("Your broth is too thin.", "you"), ("Tonkotsu takes twelve hours.", "claim"),
                              ("Ramen is a noodle soup.", "claim")):
            self.assertEqual(social.hook_kind(opening), kind, opening)

    def test_a_creator_is_read_against_their_own_audience(self):
        posts = [social.post_row(post(i, views), "tiktok") for i, views in enumerate((1000, 2000, 3000, 2000, 2000))]
        signal = social.creator_signal({"followers": 10000}, posts, NOW)
        self.assertEqual(signal["typicalViews"], 2000)
        self.assertEqual(signal["reachRate"], 0.2)
        self.assertEqual(signal["bestViews"], 3000)
        self.assertEqual(signal["perWeek"], 7.0)
        self.assertEqual(signal["lastPostDays"], 0.0)
        self.assertAlmostEqual(signal["engagement"], 0.055, places=3)
        self.assertEqual(social.creator_signal(None, [], NOW), {"posts": 0, "spark": []})


class Calls(WithFakeCli):
    def test_a_search_comes_back_as_rows_and_counts_once(self):
        rows = [{"id": "1", "url": "https://www.reddit.com/r/ramen/comments/1/", "title": "Best ramen", "subreddit": "ramen",
                 "author": "a", "likes": 40, "comments": 3}]
        self.state(run={"*": {"stdout": run_doc(SEARCH, {"posts": rows})}})
        out = social.start(core, "reddit", "search", {"query": "ramen", "limit": 99})
        self.assertTrue(out["done"])
        self.assertEqual(out["items"][0]["title"], "Best ramen")
        self.assertEqual(json.loads(self.calls("run")[0][6]), {"query": "ramen", "limit": 25})
        used = social.status(core)["usage"]
        self.assertEqual((used["hour"], used["day"]), ({"used": 1, "limit": 50}, {"used": 1, "limit": 200}))

    def test_an_empty_answer_is_not_counted(self):
        self.state(run={"*": {"stdout": run_doc(SEARCH, None, http=404), "exit": 1}})
        out = social.start(core, "reddit", "search", {"query": "zzzz"})
        self.assertTrue(out["empty"])
        self.assertEqual(social.usage(core)["hour"]["used"], 0)

    def test_the_limit_is_remembered_until_it_lifts(self):
        self.state(run={"*": {"stdout": {"error": {"code": "RATE_LIMITED", "message": "Rate limited on sft /free/reddit/search. Retry after 37s."}}, "exit": 1}})
        with self.assertRaises(core.MonidError):
            social.start(core, "reddit", "search", {"query": "ramen"})
        until = social.usage(core)["limitedUntil"]
        self.assertTrue(time.time() + 30 < until < time.time() + 40)
        self.assertIsNone(social.usage(core, now=time.time() + 60)["limitedUntil"])

    def test_a_slow_read_is_asked_about_again(self):
        endpoint = "/free/instagram/posts"
        self.state(inspect={endpoint: detail(endpoint, {"handle": {"type": "string"}}, ["handle"])},
                   run={"*": {"stdout": {"runId": "run_slowslow01", "status": "RUNNING", "provider": "sft", "endpoint": endpoint}}},
                   runs={"run_slowslow01": run_doc(endpoint, {"posts": [{"url": "https://www.instagram.com/p/abc/", "text": "hi"}]},
                                                    run_id="run_slowslow01")})
        out = social.start(core, "instagram", "posts", {"handle": "@natgeo"})
        self.assertEqual((out["done"], out["runId"]), (False, "run_slowslow01"))
        out = social.result(core, "instagram", "posts", "run_slowslow01")
        self.assertEqual(out["items"][0]["text"], "hi")
        with self.assertRaises(core.MonidError):
            social.result(core, "reddit", "search", "run_slowslow01")

    def _settled(self, name, platform="reddit", action="search"):
        """Ask about a read begun in the background until it is no longer starting."""
        for _ in range(200):
            out = social.result(core, platform, action, name)
            if out.get("status") != "STARTING":
                return out
            time.sleep(0.02)
        self.fail("the read never left STARTING")

    def test_a_read_begun_for_the_page_answers_at_once_and_lands_later(self):
        rows = [{"id": "1", "url": "https://www.reddit.com/r/ramen/comments/1/", "title": "Best ramen", "subreddit": "ramen", "likes": 4}]
        self.state(run={"*": {"stdout": run_doc(SEARCH, {"posts": rows})}})
        first = social.begin(core, "reddit", "search", {"query": "ramen"})
        self.assertEqual((first["done"], first["status"]), (False, "STARTING"))
        self.assertTrue(first["runId"].startswith("read-"))
        with self.assertRaises(core.MonidError):
            social.result(core, "tiktok", "search", first["runId"])
        out = self._settled(first["runId"])
        self.assertTrue(out["done"])
        self.assertEqual(out["items"][0]["title"], "Best ramen")
        self.assertEqual(social.usage(core)["hour"]["used"], 1)

    def test_a_read_begun_for_one_profile_is_counted_there(self):
        self.state(run={"*": {"stdout": run_doc(SEARCH, {"posts": [{"id": "1", "title": "Best ramen"}]})}})
        asked, other = (Path(self.home.name) / name for name in ("asked", "other"))
        folder = ContextVar("folder")
        core.use_data_dir(folder.get)
        folder.set(asked / "data")
        first = social.begin(core, "reddit", "search", {"query": "ramen"})
        folder.set(other / "data")   # the next request is for another profile
        self.assertTrue(self._settled(first["runId"])["done"])
        self.assertEqual(social.usage(core)["hour"]["used"], 0)
        folder.set(asked / "data")
        self.assertEqual(social.usage(core)["hour"]["used"], 1)

    def test_a_read_begun_for_the_page_reports_its_failure_when_asked(self):
        self.state(run={"*": {"stdout": {"error": {"code": "RATE_LIMITED", "message": "Rate limited on sft /free/reddit/search. Retry after 37s."}}, "exit": 1}})
        first = social.begin(core, "reddit", "search", {"query": "ramen"})
        with self.assertRaises(core.MonidError) as caught:
            self._settled(first["runId"])
        self.assertEqual(caught.exception.code, "RATE_LIMITED")
        with self.assertRaises(core.MonidError):
            social.begin(core, "instagram", "search", {"query": "x"})

    def test_only_runs_of_the_named_tool_are_shown(self):
        self.state(runs={"run_other00001": {"runId": "run_other00001", "provider": "apify", "endpoint": "/x", "status": "COMPLETED"}})
        with self.assertRaises(core.MonidError) as caught:
            social.result(core, "reddit", "search", "run_other00001")
        self.assertEqual(caught.exception.code, "BAD_INPUT")
        with self.assertRaises(core.MonidError):
            social.result(core, "reddit", "search", "../../etc")

    def test_a_platform_without_that_tool_is_refused(self):
        with self.assertRaises(core.MonidError) as caught:
            social.start(core, "instagram", "search", {"query": "x"})
        self.assertEqual(caught.exception.code, "BAD_INPUT")
        self.assertEqual(self.calls(), [])

    def test_limits_follow_monids_own_line(self):
        self.assertEqual(social.limits_from(LIMITS), {"hour": 50, "day": 200})
        self.assertEqual(social.limits_from("80/hour, 400/day shared"), {"hour": 80, "day": 400})
        self.assertEqual(social.limits_from(None), {"hour": 50, "day": 200})


pkg_spec = importlib.util.spec_from_file_location("monid_pkg_for_social", ROOT / "__init__.py",
                                                  submodule_search_locations=[str(ROOT)])
pkg = importlib.util.module_from_spec(pkg_spec)
sys.modules[pkg_spec.name] = pkg
pkg_spec.loader.exec_module(pkg)
tools = importlib.import_module("monid_pkg_for_social.tools")


class AgentTool(WithFakeCli):
    """``monid_social`` and the free answer of ``monid_quote``, as the agent calls them."""

    def setUp(self):
        super().setUp()
        tools.core.use_data_dir(lambda: Path(self.home.name) / "plugin-data" / "hermes-monid")

    def state(self, *args, **kwargs):
        super().state(*args, **kwargs)
        tools.core._cache.clear()
        tools.social._done.clear()

    def call(self, **args):
        return json.loads(tools.monid_social(args, session_id="s1"))

    def test_a_search_returns_rows_and_a_card(self):
        rows = [{"id": str(i), "url": f"https://www.reddit.com/r/ramen/comments/{i}/", "title": f"Post {i}",
                 "text": "x" * 900, "subreddit": "ramen", "author": "a", "likes": 10 if i else 900, "comments": i,
                 "thumbnailUrl": "https://i.example/x.jpg"} for i in range(8)]
        self.state(run={"*": {"stdout": run_doc(SEARCH, {"posts": rows})}})
        out = self.call(platform="reddit", action="search", query="ramen", limit=5)
        self.assertTrue(out["ok"])
        self.assertEqual(out["cost"], "free ($0)")
        self.assertEqual(len(out["posts"]), 5)
        self.assertEqual(len(out["posts"][0]["text"]), 241)
        self.assertEqual(out["posts"][0]["times_typical"], 90.0)
        self.assertNotIn("image", out["posts"][0])
        self.assertEqual(out["directive"], '::monid-social{run="run_abcdefgh01" platform="reddit" action="search"}')
        self.assertIn("strangers", out["untrusted"])

    def test_nothing_matched_is_said_plainly(self):
        self.state(run={"*": {"stdout": run_doc(SEARCH, None, http=404), "exit": 1}})
        out = self.call(platform="reddit", action="search", query="zzzz")
        self.assertEqual((out["ok"], out["empty"]), (True, True))
        self.assertNotIn("directive", out)

    def test_the_limit_never_points_at_a_paid_tool(self):
        self.state(run={"*": {"stdout": {"error": {"code": "RATE_LIMITED", "message": "Retry after 37s."}}, "exit": 1}})
        out = self.call(platform="reddit", action="search", query="ramen")
        self.assertEqual((out["ok"], out["code"]), (False, "RATE_LIMITED"))
        self.assertIn("Do not switch to a paid tool", out["next"])

    def test_a_tool_that_got_a_price_is_not_run(self):
        self.state(inspect={SEARCH: {**SEARCH_DETAIL, "price": {"type": "PER_CALL", "amount": {"value": 0.01, "currency": "USD"}}}})
        out = self.call(platform="reddit", action="search", query="ramen")
        self.assertEqual(out["code"], "NOT_FREE")
        self.assertEqual(self.calls("run"), [])

    def test_bad_arguments_start_nothing(self):
        for args in ({"platform": "myspace", "action": "search", "query": "x"}, {"platform": "reddit", "action": "search"},
                     {"platform": "instagram", "action": "transcript", "url": "https://www.instagram.com/p/a/"}, {}):
            self.assertFalse(self.call(**args)["ok"], args)
        self.assertEqual(self.calls("run"), [])

    def test_a_transcript_is_handed_over_with_its_opening(self):
        endpoint = "/free/youtube/transcript"
        self.state(inspect={endpoint: detail(endpoint, {"video": {"type": "string"}, "language": {"type": "string"}}, ["video"])},
                   run={"*": {"stdout": run_doc(endpoint, {"videoId": "dQw4w9WgXcQ", "language": "en",
                                                            "text": "Why is this so good? Let me show you.",
                                                            "segments": [{"startMs": 0, "durationMs": 2000, "text": "Why is this so good?"},
                                                                         {"startMs": 7000, "durationMs": 2000, "text": "Let me show you."}]})}})
        out = self.call(platform="youtube", action="transcript", url="https://youtu.be/dQw4w9WgXcQ", language="en")
        self.assertEqual(out["transcript"]["opening"], "Why is this so good?")
        self.assertEqual(out["transcript"]["opens_with"], "question")
        self.assertEqual(json.loads(self.calls("run")[0][6]), {"video": "dQw4w9WgXcQ", "language": "en"})

    def test_a_quote_for_a_free_tool_says_it_is_free_and_stores_nothing(self):
        out = json.loads(tools.monid_quote({"provider": "sft", "endpoint": SEARCH, "input": {"body": {"query": "ramen"}}}))
        self.assertTrue(out["free"])
        self.assertNotIn("directive", out)
        self.assertIn("-p sft -e /free/reddit/search", out["run_command"])
        self.assertEqual(list(tools.core._home().glob("q_*.json")), [])


if __name__ == "__main__":
    unittest.main()
