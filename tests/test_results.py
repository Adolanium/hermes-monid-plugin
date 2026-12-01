"""Shaping a run's output for the result card. Nothing here calls Monid."""

import importlib.util
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("monid_results_under_test", ROOT / "results.py")
results = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = results
spec.loader.exec_module(results)


class Views(unittest.TestCase):
    def test_places_are_found_inside_a_wrapper(self):
        output = {"data": {"items": [
            {"name": "Pizza Oro", "address": "Shadal St 7", "rating": 5, "reviewCount": 725,
             "latitude": 32.06, "longitude": 34.77, "url": "https://maps.example/x"},
            {"name": "Brooklyn", "address": "Moriah Ave 29", "rating": 4.6, "reviewCount": 492,
             "latitude": 32.07, "longitude": 34.78}]}}
        view = results.view(output)
        self.assertEqual((view["kind"], view["total"]), ("places", 2))
        self.assertEqual(view["items"][0], {"title": "Pizza Oro", "subtitle": "Shadal St 7", "rating": 5.0,
                                            "reviews": 725.0, "url": "https://maps.example/x",
                                            "lat": 32.06, "lng": 34.77})

    def test_coordinates_can_be_nested(self):
        view = results.view({"local_results": [
            {"title": "A", "gps_coordinates": {"latitude": 1.5, "longitude": 2.5}},
            {"title": "B", "gps_coordinates": {"latitude": 1.6, "longitude": 2.6}}]})
        self.assertEqual((view["kind"], view["items"][0]["lat"]), ("places", 1.5))

    def test_products_need_a_picture_and_a_price(self):
        item = {"title": "Headphones", "price": "$99", "thumbnail": "https://img.example/a.jpg", "source": "Shop"}
        view = results.view({"shopping_results": [item, dict(item, title="Other")]})
        self.assertEqual((view["kind"], view["items"][0]["price"], view["items"][0]["subtitle"]), ("products", "$99", "Shop"))

    def test_posts_need_text_and_an_author(self):
        view = results.view([{"text": "hello world", "author": {"userName": "ada"}, "likeCount": 12},
                             {"text": "second", "author": {"userName": "bob"}, "likeCount": 3}])
        self.assertEqual((view["kind"], view["items"][0]["author"], view["items"][0]["likes"]), ("posts", "ada", 12.0))

    def test_generated_files_become_a_gallery(self):
        view = results.view({"status": "done", "images": ["https://cdn.example/a.png", "https://cdn.example/b.mp4?sig=1"]})
        self.assertEqual(view["kind"], "media")
        self.assertEqual([m["video"] for m in view["media"]], [False, True])

    def test_signed_links_under_a_media_key_are_media(self):
        view = results.view({"task": "done", "image_urls": ["https://cdn.example/out/abc123?sig=9"],
                             "model_urls": {"glb": "https://cdn.example/model.glb"}})
        self.assertEqual((view["kind"], [m["url"] for m in view["media"]]), ("media", ["https://cdn.example/out/abc123?sig=9"]))
        nested = results.view({"output": {"video": {"url": "https://cdn.example/v/99?token=1"}}})
        self.assertEqual((nested["kind"], nested["media"][0]["video"]), ("media", True))
        self.assertEqual(results.view({"docs": {"url": "https://example.com/page"}})["kind"], "facts")

    def test_anything_else_is_a_table(self):
        view = results.view({"items": [{"sku": "a1", "stock": 4, "nested": {"x": 1}}, {"sku": "b2", "stock": 0}]})
        self.assertEqual((view["kind"], view["columns"], view["rows"]), ("table", ["sku", "stock"], [["a1", "4"], ["b2", "0"]]))

    def test_an_answer_with_no_list_becomes_facts(self):
        view = results.view({"coins": {"bitcoin": {"price": 97000.5, "symbol": "BTC"}}})
        self.assertEqual(view["kind"], "facts")
        self.assertIn(["coins.bitcoin.price", "97000.5"], view["facts"])
        self.assertEqual(results.view(None)["kind"], "facts")

    def test_only_https_links_and_plain_text_get_through(self):
        view = results.view([{"title": "x‮y\x00z", "url": "javascript:alert(1)", "image": "http://insecure/a.png",
                              "text": "t" * 900, "author": "a"},
                             {"title": "ok", "url": "https://fine.example/", "text": "b", "author": "c"}])
        first = view["items"][0]
        self.assertEqual(first["title"], "xyz")
        self.assertNotIn("url", first)
        self.assertNotIn("image", first)
        self.assertLessEqual(len(first["text"]), results.MAX_TEXT + 1)
        self.assertEqual(view["items"][1]["url"], "https://fine.example/")

    def test_long_lists_are_cut_and_say_so(self):
        view = results.view([{"name": f"n{i}", "value": i} for i in range(100)])
        self.assertEqual((len(view["items"]), view["total"], view["truncated"]), (results.MAX_ITEMS, 100, True))


class NestedMediaTest(unittest.TestCase):
    def test_a_picture_inside_a_chat_style_answer_is_found(self):
        output = {"request_id": "r", "output": {"choices": [{"message": {"role": "assistant", "content": [
            {"type": "image", "image": "https://files.example.com/1d/7a/picture-without-an-ending?Expires=1"}]},
            "finish_reason": "stop"}]}, "usage": {"output_image_count": 1}}
        shown = results.view(output)
        self.assertEqual(shown["kind"], "media")
        self.assertEqual(len(shown["media"]), 1)
        self.assertFalse(shown["media"][0]["video"])


class PhotoSearchTest(unittest.TestCase):
    def test_rows_that_are_only_pictures_are_shown_as_pictures(self):
        rows = [{"alt": None, "blurHash": "L98", "color": "#262626", "height": 6000,
                 "urls": {"regular": f"https://images.example.com/photo-{n}?w=1080"}, "imageUrl": f"https://images.example.com/photo-{n}.jpg"}
                for n in range(10)]
        shown = results.view({"data": rows})
        self.assertEqual(shown["kind"], "media")
        self.assertEqual(len(shown["media"]), 10)
        self.assertEqual(shown["total"], 10)


class DescribedFileTest(unittest.TestCase):
    def test_a_link_beside_its_content_type_is_a_picture(self):
        output = {"created": 1, "size": "1024x1536", "usage": {"total_tokens": 10},
                  "image": {"download_link": "https://files.example.com/Tr5v41r6_UtB", "content_type": "image/png",
                            "link_expires_at": "2026-12-01T07:25:35.000Z"}}
        shown = results.view(output)
        self.assertEqual(shown["kind"], "media")
        self.assertEqual(shown["media"], [{"url": "https://files.example.com/Tr5v41r6_UtB", "video": False}])

    def test_a_sound_file_is_not_shown_as_a_picture(self):
        output = {"audio": {"download_link": "https://files.example.com/abc", "content_type": "audio/mpeg"}}
        self.assertNotEqual(results.view(output)["kind"], "media")


if __name__ == "__main__":
    unittest.main()
