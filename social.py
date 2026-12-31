"""Reading Reddit, TikTok, YouTube and Instagram through Monid's free social tools.

Monid's own provider ``sft`` ("Simple Free Tools") publishes public social data at $0 per call,
with a limit per workspace (50 an hour and 200 a day across the social tools). Nothing is charged,
so these are the runs the Social page and the ``monid_social`` tool start without a quote. Every
one goes through ``core.run_free``, which reads the published price first and refuses anything
that is not $0.

This module knows which tool reads what, fills a tool's input from the schema Monid reports for
it (the field names are Monid's to change), and turns an answer into rows a page can draw. The
answers were written by strangers: every value is cut to length and passed on as plain text, and
only https links are kept.

It is loaded both inside the plugin package and on its own by the Desktop backend, so the
functions that call Monid take ``core`` (core.py) as their first argument.
"""

from __future__ import annotations

import base64
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from contextvars import copy_context
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlparse

PROVIDER = "sft"

# What can be read, per platform. The names on the left are this plugin's; the paths are Monid's.
TOOLS = {
    "reddit": {"search": "/free/reddit/search", "posts": "/free/reddit/subreddit-posts",
               "post": "/free/reddit/post", "comments": "/free/reddit/comments", "profile": "/free/reddit/user"},
    "tiktok": {"search": "/free/tiktok/search", "posts": "/free/tiktok/videos", "post": "/free/tiktok/video",
               "comments": "/free/tiktok/comments", "profile": "/free/tiktok/profile",
               "transcript": "/free/tiktok/transcript"},
    "youtube": {"search": "/free/youtube/search", "posts": "/free/youtube/channel-videos",
                "post": "/free/youtube/video", "comments": "/free/youtube/comments",
                "profile": "/free/youtube/channel", "transcript": "/free/youtube/transcript"},
    "instagram": {"posts": "/free/instagram/posts", "reels": "/free/instagram/reels",
                  "comments": "/free/instagram/comments", "profile": "/free/instagram/profile"},
}
# What an action's answer holds, and what the action is given.
KIND = {"search": "posts", "posts": "posts", "reels": "posts", "comments": "comments", "post": "post",
        "profile": "profile", "transcript": "transcript"}
ROLE = {"search": "query", "posts": "handle", "reels": "handle", "profile": "handle", "post": "target",
        "comments": "target", "transcript": "target"}

# The free tier's own numbers, used when Monid's limits text cannot be read.
LIMITS = {"hour": 50, "day": 200}
MAX_ITEMS = 50
MAX_SEGMENTS = 160
OPENING_MS = 6000

_RUN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$")
_CONTROL = re.compile("[" + "".join(
    f"{chr(low)}-{chr(high)}" for low, high in ((0x00, 0x08), (0x0B, 0x1F), (0x202A, 0x202E), (0x2066, 0x2069))) + "]")


# ---------------------------------------------------------------------------
# Values from a stranger
# ---------------------------------------------------------------------------

def _text(value, limit: int = 400) -> str | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return str(value)
    if not isinstance(value, str):
        return None
    cleaned = _CONTROL.sub("", value).strip()
    if not cleaned:
        return None
    return cleaned[:limit] + ("…" if len(cleaned) > limit else "")


def _https(value) -> str | None:
    if isinstance(value, str) and value.startswith("https://") and len(value) < 2000 and not re.search(r"\s", value):
        return value
    return None


def _count(value) -> int | None:
    """A count of something: views, likes, followers. Never negative, never a boolean."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value) if value >= 0 else None
    if isinstance(value, str) and re.fullmatch(r"\s*\d{1,15}\s*", value):
        return int(value)
    return None


def _when(value) -> int | None:
    """A posting time as milliseconds since 1970, from an ISO date or a number of seconds or ms."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        stamp = float(value)
        stamp = stamp * 1000 if stamp < 1e11 else stamp
        return int(stamp) if 0 < stamp < 4.1e12 else None
    if isinstance(value, str):
        text = value.strip()
        if re.fullmatch(r"\d{9,13}", text):
            return _when(int(text))
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(parsed.timestamp() * 1000)
    return None


def _first(item: dict, keys, convert):
    for key in keys:
        if key in item:
            found = convert(item[key])
            if found is not None:
                return found
    return None


def _name(value) -> str | None:
    """Who wrote something: a handle, or the handle inside {"handle": …, "displayName": …}."""
    if isinstance(value, dict):
        value = next((value[k] for k in ("handle", "username", "name", "displayName", "title", "id") if value.get(k)), None)
    text = _text(value, 80)
    return text.lstrip("@") if text else None


_ACCOUNT = re.compile(r"@[\w.\-]{2,60}|UC[\w-]{22}")


def _lookup_name(item: dict) -> str | None:
    """The name an account can be looked up by, when a post carries one that is clearly that: an
    @handle or a channel id, as against a display name such as "Marques Brownlee"."""
    for key in ("handle", "authorHandle", "channelHandle", "username", "author", "channel", "channelId"):
        value = item.get(key)
        value = value.get("handle") or value.get("username") if isinstance(value, dict) else value
        if isinstance(value, str) and _ACCOUNT.fullmatch(value.strip()):
            return value.strip().lstrip("@")
    return None


# ---------------------------------------------------------------------------
# Input: a tool's own schema, filled from what the page knows
# ---------------------------------------------------------------------------

# Field names a tool may use for each thing it is given, most likely first. Matched without case.
_NAMES = {
    "query": ("query", "q", "keyword", "keywords", "search", "searchquery", "term", "text"),
    "handle": ("handle", "username", "user", "account", "subreddit", "channel", "channelhandle", "name",
               "profile", "channelid", "url", "id"),
    "target": ("video", "post", "url", "videourl", "posturl", "link", "id", "videoid", "postid"),
}
_LIMIT_NAMES = ("limit", "count", "maxresults", "max", "num", "size", "maxitems")
_LANGUAGE_NAMES = ("language", "lang")
_URLISH = re.compile(r"(url|link)$", re.I)
_IDISH = re.compile(r"id$", re.I)

_PROFILE_URL = {
    ("reddit", "posts"): "https://www.reddit.com/r/{}/",
    ("reddit", "profile"): "https://www.reddit.com/user/{}/",
    ("tiktok", "*"): "https://www.tiktok.com/@{}",
    ("youtube", "*"): "https://www.youtube.com/@{}",
    ("instagram", "*"): "https://www.instagram.com/{}/",
}


def fields(detail: dict) -> list[dict]:
    """The inputs a tool takes, from what ``monid inspect`` reports for it."""
    spec_in = detail.get("input") if isinstance(detail.get("input"), dict) else {}
    if not spec_in and isinstance(detail.get("inputSchema"), dict):
        spec_in = {"body": detail["inputSchema"]}
    out = []
    for part in ("body", "queryParams", "pathParams"):
        schema = spec_in.get(part)
        props = schema.get("properties") if isinstance(schema, dict) else None
        if not isinstance(props, dict):
            continue
        required = schema.get("required") if isinstance(schema.get("required"), list) else []
        for key, spec in props.items():
            if isinstance(spec, dict):
                out.append({"part": part, "key": str(key), "spec": spec, "required": key in required})
    return out


def _kind_of(spec: dict) -> str:
    kind = spec.get("type")
    return str(kind[0] if isinstance(kind, list) and kind else kind or "string")


def _examples(spec: dict) -> str:
    parts = [spec.get("description"), spec.get("example"), spec.get("pattern"), spec.get("default")]
    parts += spec.get("examples") if isinstance(spec.get("examples"), list) else []
    return " ".join(str(part) for part in parts if isinstance(part, (str, int, float)))


def handle_of(text: str) -> str:
    """The bare name in whatever was typed or pasted: @name, r/name, u/name, or a profile link."""
    text = str(text or "").strip()
    if text.startswith(("https://", "http://")):
        parts = [part for part in urlparse(text).path.split("/") if part]
        if len(parts) >= 2 and parts[0] in ("r", "u", "user", "c", "channel"):
            return parts[1]
        return parts[0].lstrip("@") if parts else ""
    return re.sub(r"^(?:/?[ru]/|@)", "", text).strip("/ ")


def post_id_of(platform: str, url: str) -> str | None:
    """The id inside a post's link, for a tool that takes the id."""
    try:
        parsed = urlparse(str(url or ""))
    except ValueError:
        return None
    path = parsed.path or ""
    if platform == "youtube":
        if parsed.netloc.endswith("youtu.be"):
            return path.strip("/").split("/")[0] or None
        found = parse_qs(parsed.query).get("v")
        if found:
            return found[0]
        match = re.search(r"/(?:shorts|embed|live)/([\w-]{6,})", path)
        return match.group(1) if match else None
    if platform == "tiktok":
        match = re.search(r"/video/(\d+)", path)
        return match.group(1) if match else None
    if platform == "reddit":
        match = re.search(r"/comments/([a-z0-9]+)", path)
        return match.group(1) if match else None
    if platform == "instagram":
        match = re.search(r"/(?:p|reel|reels|tv)/([\w-]+)", path)
        return match.group(1) if match else None
    return None


def _post_url_of(platform: str, post_id: str) -> str | None:
    if platform == "youtube":
        return f"https://www.youtube.com/watch?v={post_id}"
    if platform == "reddit":
        return f"https://www.reddit.com/comments/{post_id}/"
    return None


def _fit(spec: dict, value):
    """A value in the type the field asks for."""
    kind = _kind_of(spec)
    if kind == "array":
        return [value]
    if kind in ("integer", "number") and isinstance(value, str) and re.fullmatch(r"\d+", value):
        return int(value)
    return value


def _fill_default(spec: dict):
    if spec.get("default") is not None:
        return spec["default"]
    options = spec.get("enum")
    if isinstance(options, list) and options:
        return options[0]
    return None


def build_input(core, detail: dict, platform: str, action: str, params: dict) -> dict:
    """The input for one call, in the shape ``monid run`` takes.

    ``params`` holds what the caller knows: ``query``, ``handle``, ``url``, ``id``, and optionally
    ``limit`` and ``language``. Which field each goes in is read from the tool's schema.
    """
    role = ROLE[action]
    known = fields(detail)
    if not known:
        raise core.MonidError("SCHEMA", f"Monid did not report an input for {detail.get('endpoint') or action}.")
    by_name = {field["key"].lower(): field for field in known}
    query = str(params.get("query") or "").strip()
    handle = handle_of(params.get("handle") or params.get("url") or "") if role == "handle" else ""
    url = _https(str(params.get("url") or "").strip())
    post_id = str(params.get("id") or "").strip() or (post_id_of(platform, url) if url else None)

    def value_for(field: dict):
        key = field["key"]
        if role == "query":
            return query or None
        if role == "handle":
            if not handle:
                return None
            if _URLISH.search(key):
                template = _PROFILE_URL.get((platform, action)) or _PROFILE_URL.get((platform, "*"))
                return template.format(handle) if template else None
            # Reddit names never take a prefix here; elsewhere follow what the field's own text shows.
            return f"@{handle}" if "@" in _examples(field["spec"]) and platform != "reddit" else handle
        if _URLISH.search(key):
            return url or (_post_url_of(platform, post_id) if post_id else None)
        if _IDISH.search(key):
            return post_id
        # "video", "post": the id when there is one, else the link.
        return post_id or url

    main = next((by_name[name] for name in _NAMES[role] if name in by_name and value_for(by_name[name]) is not None), None)
    if main is None:
        strings = [field for field in known if _kind_of(field["spec"]) in ("string", "array")]
        needed = [field for field in strings if field["required"]]
        only = needed[0] if len(needed) == 1 else strings[0] if len(strings) == 1 else None
        main = only if only is not None and value_for(only) is not None else None
    if main is None:
        if (role == "query" and not query) or (role == "handle" and not handle) or (role == "target" and not (url or post_id)):
            what = {"query": "what to search for", "handle": "an account, a channel or a subreddit",
                    "target": "a post's link or id"}[role]
            raise core.MonidError("BAD_INPUT", f"This needs {what}.")
        names = ", ".join(field["key"] for field in known[:8])
        raise core.MonidError("SCHEMA", f"{detail.get('endpoint')} takes {names}, and none of them is a place "
                                        f"for the {role}. The tool may have changed.")

    out: dict = {main["part"]: {main["key"]: _fit(main["spec"], value_for(main))}}

    def put(names, value, low=None):
        field = next((by_name[name] for name in names if name in by_name and by_name[name] is not main), None)
        if field is None or value is None:
            return
        spec = field["spec"]
        if isinstance(value, int) and not isinstance(value, bool):
            top = spec.get("maximum")
            value = min(value, int(top)) if isinstance(top, (int, float)) else value
            value = max(value, low) if low is not None else value
        options = spec.get("enum")
        if isinstance(options, list) and value not in options:
            return
        out.setdefault(field["part"], {})[field["key"]] = value

    limit = params.get("limit")
    put(_LIMIT_NAMES, limit if isinstance(limit, int) and not isinstance(limit, bool) and limit > 0 else None, 1)
    language = str(params.get("language") or "").strip()[:12]
    put(_LANGUAGE_NAMES, language or None)

    for field in known:
        if field["required"] and field["key"] not in out.get(field["part"], {}):
            value = _fill_default(field["spec"])
            if value is None and field["key"].lower() in _LANGUAGE_NAMES:
                value = "en"
            if value is None and field["key"].lower() in _LIMIT_NAMES:
                top = field["spec"].get("maximum")
                value = min(int(top), 20) if isinstance(top, (int, float)) and top >= 1 else 20
            if value is None:
                raise core.MonidError("SCHEMA", f"{detail.get('endpoint')} needs \"{field['key']}\", which the "
                                                "Social page does not know how to fill. The tool may have changed.")
            out.setdefault(field["part"], {})[field["key"]] = value
    return out


# ---------------------------------------------------------------------------
# Output: rows a page can draw
# ---------------------------------------------------------------------------

_LIST_KEYS = ("posts", "videos", "items", "results", "data", "comments", "reels", "people")


def _rows(output, depth: int = 0):
    """The list of records in an answer: a well-known key first, else the longest list of objects."""
    if isinstance(output, list):
        return output if output and all(isinstance(row, dict) for row in output[:5]) else None
    if not isinstance(output, dict) or depth > 3:
        return None
    for key in _LIST_KEYS:
        found = _rows(output.get(key), depth + 1) if key in output else None
        if found:
            return found
    best = None
    for value in output.values():
        found = _rows(value, depth + 1)
        if found and (best is None or len(found) > len(best)):
            best = found
    return best


def _record(output, marks) -> dict | None:
    """The one record in an answer (a profile, a post, a transcript), found by a field it must have."""
    if isinstance(output, dict):
        if any(mark in output for mark in marks):
            return output
        for key in ("data", "result", "profile", "post", "video", "channel", "user", "account", "transcript"):
            found = _record(output.get(key), marks)
            if found:
                return found
    return None


_TAG = re.compile(r"#([^\W_][\w]{1,40})", re.UNICODE)


def post_row(item: dict, platform: str) -> dict:
    text = _first(item, ("text", "caption", "description", "body", "selftext"), lambda v: _text(v, 600))
    row = {
        "id": _first(item, ("id", "videoId", "postId"), lambda v: _text(v, 80)),
        "url": _first(item, ("url", "link", "permalink"), _https),
        "title": _first(item, ("title", "headline"), lambda v: _text(v, 240)),
        "text": text,
        "author": _first(item, ("author", "handle", "username", "user", "owner"), _name),
        "community": _first(item, ("subreddit", "channel", "channelName"), _name),
        "handle": _lookup_name(item),
        "likes": _first(item, ("likes", "score", "upvotes", "likeCount"), _count),
        "comments": _first(item, ("comments", "commentCount", "numComments"), _count),
        "shares": _first(item, ("shares", "shareCount"), _count),
        "views": _first(item, ("views", "viewCount", "playCount", "plays"), _count),
        "seconds": _first(item, ("durationSeconds", "duration"), _count),
        "at": _first(item, ("postedAt", "createdAt", "publishedAt", "date", "timestamp"), _when),
        "image": _first(item, ("thumbnailUrl", "thumbnail", "cover", "image"), _https),
        "ratio": item.get("upvoteRatio") if isinstance(item.get("upvoteRatio"), (int, float))
        and not isinstance(item.get("upvoteRatio"), bool) and 0 <= item["upvoteRatio"] <= 1 else None,
    }
    tags = item.get("hashtags") if isinstance(item.get("hashtags"), list) else None
    found = [_text(tag, 40) for tag in tags[:12]] if tags else _TAG.findall(f"{row['title'] or ''} {text or ''}")[:12]
    tags = [tag.lstrip("#").lower() for tag in found if tag]
    if tags:
        row["tags"] = tags
    row["platform"] = platform
    return {key: value for key, value in row.items() if value is not None}


def comment_row(item: dict) -> dict:
    row = {
        "id": _first(item, ("id", "commentId"), lambda v: _text(v, 80)),
        "author": _first(item, ("author", "handle", "username", "user"), _name),
        "text": _first(item, ("text", "body", "content"), lambda v: _text(v, 700)),
        "likes": _first(item, ("likes", "score", "likeCount"), _count),
        "replies": _first(item, ("replies", "replyCount"), _count),
        "at": _first(item, ("postedAt", "createdAt", "date"), _when),
        "depth": _first(item, ("depth",), _count),
    }
    return {key: value for key, value in row.items() if value is not None}


def profile_row(item: dict, platform: str) -> dict:
    row = {
        "handle": _first(item, ("handle", "username", "name"), _name),
        "name": _first(item, ("displayName", "title", "fullName"), lambda v: _text(v, 120)),
        "bio": _first(item, ("bio", "description", "about"), lambda v: _text(v, 500)),
        "followers": _first(item, ("followers", "subscribers", "followerCount"), _count),
        "following": _first(item, ("following", "followingCount"), _count),
        "posts": _first(item, ("posts", "videos", "videoCount", "postCount"), _count),
        "likes": _first(item, ("likes", "hearts", "likeCount"), _count),
        "postKarma": _first(item, ("postKarma",), _count),
        "commentKarma": _first(item, ("commentKarma",), _count),
        "verified": item.get("verified") if isinstance(item.get("verified"), bool) else None,
        "private": item.get("private") if isinstance(item.get("private"), bool) else None,
        "avatar": _first(item, ("avatarUrl", "avatar", "thumbnailUrl"), _https),
        "url": _first(item, ("url", "link"), _https),
        "link": _first(item, ("externalUrl", "website"), _https),
        "joined": _first(item, ("joinedAt", "createdAt"), _when),
        "channelId": _first(item, ("channelId",), lambda v: _text(v, 60)),
    }
    row["platform"] = platform
    return {key: value for key, value in row.items() if value is not None}


_SENTENCE = re.compile(r"(?<=[.!?…])\s+")
_NUMBER_WORD = r"(?:one|two|three|four|five|six|seven|eight|nine|ten|hundred|thousand|million|billion)"


def hook_kind(opening: str) -> str:
    """How a video opens, by rule: a question, a number, a command, talking to you, a story, or a
    claim. It reads the words only; it is a label for scanning a wall of openings, not a judgment."""
    text = (opening or "").strip().lower()
    first = _SENTENCE.split(text)[0] if text else ""
    if "?" in first or re.match(r"(what|why|how|who|when|where|which|did|do|does|is|are|can|could|would|have|ever)\b", first):
        return "question"
    if re.search(rf"(^|\s)(\$?\d[\d,.]*%?|{_NUMBER_WORD})(\s|$)", first):
        return "number"
    if re.match(r"(stop|don'?t|do not|never|always|watch|look|listen|imagine|try|let me|let's|here'?s|here is|this is|meet)\b", first):
        return "command"
    if re.match(r"(i|i'?m|i'?ve|i'?d|my|we|we'?re|our|so i)\b", first):
        return "story"
    if re.search(r"\byou(r|'re|'ve|'ll)?\b", first):
        return "you"
    return "claim"


def transcript_row(item: dict) -> dict:
    segments = []
    raw = item.get("segments") if isinstance(item.get("segments"), list) else []
    for part in raw:
        if not isinstance(part, dict):
            continue
        said = _text(part.get("text"), 300)
        start = _count(part.get("startMs"))
        if said is None:
            continue
        segments.append({"s": start or 0, "d": _count(part.get("durationMs")) or 0, "t": said})
    full = _text(item.get("text"), 12000) or " ".join(part["t"] for part in segments)[:12000]
    # The opening: what is said in the first seconds, at least one line and never mid-word.
    opening = ""
    for part in segments:
        if opening and (part["s"] >= OPENING_MS or len(opening) > 200):
            break
        opening = f"{opening} {part['t']}".strip()
    if not opening and full:
        opening = " ".join(_SENTENCE.split(full)[:2])
    opening = re.sub(r"\s+", " ", opening)[:280].strip()
    last = segments[-1] if segments else None
    row = {
        "videoId": _first(item, ("videoId", "id"), lambda v: _text(v, 80)),
        "language": _text(item.get("language"), 12),
        "text": full,
        "opening": opening or None,
        "hook": hook_kind(opening) if opening else None,
        "words": len(full.split()) if full else 0,
        "seconds": round((last["s"] + last["d"]) / 1000) if last else None,
        "segments": segments[:MAX_SEGMENTS],
    }
    return {key: value for key, value in row.items() if value is not None}


def _median(values: list) -> float | None:
    values = sorted(values)
    if not values:
        return None
    middle = len(values) // 2
    return float(values[middle]) if len(values) % 2 else (values[middle - 1] + values[middle]) / 2


def stats(platform: str, items: list[dict], now: float | None = None) -> dict:
    """What a list of posts adds up to. Also marks the posts far above the list's own median with
    ``lift``: how many times the typical post they reached."""
    now_ms = (now if now is not None else time.time()) * 1000
    metric = "likes" if platform == "reddit" else "views"
    typical = _median([item[metric] for item in items if isinstance(item.get(metric), int)])
    for item in items:
        value = item.get(metric)
        if typical and isinstance(value, int) and len(items) >= 5 and value >= typical * 3:
            item["lift"] = round(value / typical, 1)

    def total(key):
        # None when no post carries the number at all: unknown is not the same as zero.
        known = [item[key] for item in items if isinstance(item.get(key), int)]
        return sum(known) if known else None

    def ranked(key, limit):
        groups: dict[str, dict] = {}
        for item in items:
            name = item.get(key)
            if not name:
                continue
            entry = groups.setdefault(name.lower(), {"name": name, "posts": 0, "reach": None, "best": None})
            if key == "author" and item.get("handle"):
                entry["handle"] = item["handle"]
            entry["posts"] += 1
            if isinstance(item.get(metric), int):
                entry["reach"] = (entry["reach"] or 0) + item[metric]
            if entry["best"] is None or (item.get(metric) or 0) > (entry["best"].get(metric) or 0):
                entry["best"] = {k: item.get(k) for k in ("title", "text", "url", "image", metric) if item.get(k) is not None}
        return sorted(groups.values(), key=lambda entry: (-(entry["reach"] or 0), -entry["posts"]))[:limit]

    tags: dict[str, int] = {}
    for item in items:
        for tag in set(item.get("tags") or []):
            tags[tag] = tags.get(tag, 0) + 1
    days: dict[str, int] = {}
    fresh = 0
    for item in items:
        at = item.get("at")
        if not isinstance(at, int):
            continue
        if 0 <= now_ms - at <= 7 * 86400000:
            fresh += 1
        day = datetime.fromtimestamp(at / 1000, timezone.utc).date().isoformat()
        days[day] = days.get(day, 0) + 1
    return {
        "posts": len(items), "metric": metric, "typical": typical,
        "views": total("views"), "likes": total("likes"), "comments": total("comments"), "shares": total("shares"),
        "creators": ranked("author", 10),
        "communities": ranked("community", 8) if platform in ("reddit", "youtube") else [],
        "tags": [{"tag": tag, "posts": count} for tag, count in sorted(tags.items(), key=lambda kv: (-kv[1], kv[0]))[:10]
                 if count > 1 or len(tags) <= 6],
        "days": days, "fresh": fresh, "breakouts": sum(1 for item in items if item.get("lift")),
    }


def creator_signal(profile: dict | None, posts: list[dict], now: float | None = None) -> dict:
    """A creator's recent posts against their own audience: what a typical post reaches, how much
    of it reacts, and how often they post. Each number is left out when the posts cannot say."""
    now_ms = (now if now is not None else time.time()) * 1000
    views = [post["views"] for post in posts if isinstance(post.get("views"), int)]
    typical = _median(views)
    followers = (profile or {}).get("followers")
    reacted = sum((post.get("likes") or 0) + (post.get("comments") or 0) + (post.get("shares") or 0)
                  for post in posts if isinstance(post.get("views"), int) and post["views"] > 0)
    seen = sum(post["views"] for post in posts if isinstance(post.get("views"), int) and post["views"] > 0)
    times = sorted(post["at"] for post in posts if isinstance(post.get("at"), int))
    span_days = (times[-1] - times[0]) / 86400000 if len(times) >= 3 else 0
    out = {
        "posts": len(posts),
        "typicalViews": typical,
        "bestViews": max(views) if views else None,
        "reachRate": round(typical / followers, 4) if typical is not None and isinstance(followers, int) and followers > 0 else None,
        "engagement": round(reacted / seen, 4) if seen else None,
        "perWeek": round((len(times) - 1) / span_days * 7, 1) if span_days >= 1 else None,
        "lastPostDays": round((now_ms - times[-1]) / 86400000, 1) if times else None,
        # Steady when the typical post is close to the best one; a single hit pulls this down.
        "steady": round(typical / max(views), 3) if views and typical and max(views) > 0 else None,
        "spark": [post.get("views") or 0 for post in sorted(posts, key=lambda post: post.get("at") or 0)][-12:],
    }
    return {key: value for key, value in out.items() if value is not None}


def _provider_message(run: dict) -> str | None:
    response = run.get("providerResponse") if isinstance(run.get("providerResponse"), dict) else {}
    for holder in (response.get("error"), response.get("data"), run.get("error"), run.get("output")):
        if isinstance(holder, str):
            return _text(holder, 240)
        if isinstance(holder, dict):
            found = next((holder[key] for key in ("message", "error", "detail", "reason") if isinstance(holder.get(key), str)), None)
            if found:
                return _text(found, 240)
    return None


def shape(platform: str, action: str, run: dict, now: float | None = None) -> dict:
    """A finished run as the Social page and the agent tool read it."""
    response = run.get("providerResponse") if isinstance(run.get("providerResponse"), dict) else {}
    http = response.get("httpStatus") if isinstance(response.get("httpStatus"), int) else None
    status = str(run.get("status") or "")
    out = {"runId": run.get("runId"), "platform": platform, "action": action, "kind": KIND[action], "status": status,
           "done": True, "empty": False, "error": None, "httpStatus": http, "createdAt": run.get("createdAt"),
           "completedAt": run.get("completedAt")}
    message = _provider_message(run)
    if status == "COMPLETED" and http == 404:
        # The free tools answer 404 for "nothing there": no match, no captions, a private account.
        out["empty"] = True
        out["note"] = message or "Nothing matched."
        return out
    if status != "COMPLETED" or (http is not None and http >= 400):
        limited = http == 429 or bool(message and re.search(r"rate.?limit|too many|quota", message, re.I))
        out["error"] = {"code": "RATE_LIMITED" if limited else "PROVIDER" if status == "COMPLETED" else status,
                        "message": message or ("The free limit was reached." if limited else
                                               f"The run ended as {status.lower().replace('_', ' ')}." if status != "COMPLETED"
                                               else f"The platform answered {http}.")}
        return out

    output = run.get("output")
    kind = KIND[action]
    if kind == "posts":
        rows = _rows(output) or []
        items = [post_row(row, platform) for row in rows[:MAX_ITEMS] if isinstance(row, dict)]
        items = [item for item in items if item.get("url") or item.get("title") or item.get("text")]
        out["items"] = items
        out["stats"] = stats(platform, items, now)
        if ROLE[action] == "handle":
            out["signal"] = creator_signal(None, items, now)   # one account's posts: how they do
        out["empty"] = not items
    elif kind == "comments":
        rows = _rows(output) or []
        items = [comment_row(row) for row in rows[:MAX_ITEMS] if isinstance(row, dict)]
        out["items"] = [item for item in items if item.get("text")]
        out["empty"] = not out["items"]
    elif kind == "post":
        record = _record(output, ("url", "title", "text", "id"))
        out["post"] = post_row(record, platform) if record else None
        out["empty"] = not out["post"]
    elif kind == "profile":
        record = _record(output, ("handle", "displayName", "followers", "username"))
        out["profile"] = profile_row(record, platform) if record else None
        out["empty"] = not out["profile"]
    else:
        record = _record(output, ("segments", "text", "videoId"))
        out["transcript"] = transcript_row(record) if record else None
        out["empty"] = not (out["transcript"] and out["transcript"].get("text"))
    return out


# ---------------------------------------------------------------------------
# The free limit, as far as this machine can count it
# ---------------------------------------------------------------------------

_usage_lock = threading.Lock()
_USAGE_KEEP = 600


def _usage_file(core) -> Path:
    return core._home().parent / "social-usage.json"


def _usage_load(core) -> dict:
    import json

    try:
        data = json.loads(_usage_file(core).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    data = data if isinstance(data, dict) else {}
    calls = [call for call in (data.get("calls") or []) if isinstance(call, list) and len(call) == 2
             and isinstance(call[0], (int, float))]
    return {"calls": calls, "limitedUntil": data.get("limitedUntil") if isinstance(data.get("limitedUntil"), (int, float)) else None}


def _usage_change(core, change) -> None:
    with _usage_lock:
        data = _usage_load(core)
        change(data)
        cutoff = time.time() - 26 * 3600
        data["calls"] = [call for call in data["calls"] if call[0] >= cutoff][-_USAGE_KEEP:]
        try:
            core._write(_usage_file(core), data)
        except OSError:
            pass  # counting is a courtesy; a call is never refused over it


def note_call(core, run_id: str) -> None:
    _usage_change(core, lambda data: data["calls"].append([time.time(), str(run_id)]))


def forget_call(core, run_id: str) -> None:
    """An empty answer does not count against the limit, so it is taken back off the count."""
    def change(data):
        data["calls"] = [call for call in data["calls"] if call[1] != str(run_id)]

    _usage_change(core, change)


def note_limited(core, message: str) -> None:
    found = re.search(r"(\d+)\s*s\b", message or "")
    seconds = min(int(found.group(1)), 24 * 3600) if found else 0

    def change(data):
        data["limitedUntil"] = time.time() + seconds if seconds else None

    if seconds:
        _usage_change(core, change)


def limits_from(text) -> dict:
    """50/hour, 200/day out of Monid's own limits line, so a change there shows up here."""
    first: dict[str, int] = {}
    for count, unit in re.findall(r"(\d+)\s*/\s*(hour|day)", str(text or "")):
        first.setdefault(unit, int(count))  # the first of each is the social tools' own share
    return {**LIMITS, **{unit: count for unit, count in first.items() if 0 < count < 100000}}


def usage(core, limits_text=None, now: float | None = None) -> dict:
    """Calls counted from this machine against the free limit: the last hour and the UTC day. Other
    apps on the same workspace spend from the same limit, so Monid's own answer is what decides."""
    now = now if now is not None else time.time()
    data = _usage_load(core)
    today = datetime.fromtimestamp(now, timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    limits = limits_from(limits_text)
    limited = data["limitedUntil"] if data["limitedUntil"] and data["limitedUntil"] > now else None
    return {
        "hour": {"used": sum(1 for call in data["calls"] if call[0] > now - 3600), "limit": limits["hour"]},
        "day": {"used": sum(1 for call in data["calls"] if call[0] >= today.timestamp()), "limit": limits["day"]},
        "resetsAt": (today + timedelta(days=1)).isoformat().replace("+00:00", "Z"),
        "limitedUntil": limited,
        "paused": core.free_paused(),
    }


# ---------------------------------------------------------------------------
# Calls
# ---------------------------------------------------------------------------

_done: dict[str, dict] = {}
_limits_text: list = [None]


def endpoint_for(core, platform: str, action: str) -> str:
    endpoint = (TOOLS.get(str(platform)) or {}).get(str(action))
    if not endpoint:
        raise core.MonidError("BAD_INPUT", f"There is no free tool for {action} on {platform}.")
    return endpoint


def _answer(core, platform: str, action: str, run: dict) -> dict:
    if run.get("status") not in core.TERMINAL:
        return {"runId": run.get("runId"), "platform": platform, "action": action, "kind": KIND[action],
                "status": run.get("status"), "done": False}
    core.free_settle(run)
    out = shape(platform, action, run)
    if out["empty"]:
        forget_call(core, str(run.get("runId")))
    if (out.get("error") or {}).get("code") == "RATE_LIMITED":
        note_limited(core, out["error"]["message"])
    if len(_done) > 80:
        _done.clear()
    _done[str(run.get("runId"))] = out
    return out


def start(core, platform: str, action: str, params: dict) -> dict:
    """Start one free read. The answer is the finished result when the tool answered at once, and
    otherwise a run to ask about again with ``result``."""
    endpoint = endpoint_for(core, platform, action)
    detail = core.inspect(PROVIDER, endpoint)
    offer = detail.get("offer") if isinstance(detail.get("offer"), dict) else {}
    _limits_text[0] = offer.get("limits") or detail.get("limits") or _limits_text[0]
    run_input = build_input(core, detail, platform, action, params if isinstance(params, dict) else {})
    try:
        run = core.run_free(PROVIDER, endpoint, run_input)
    except core.MonidError as exc:
        if exc.code == "RATE_LIMITED":
            note_limited(core, exc.message)
        raise
    note_call(core, str(run.get("runId")))
    return _answer(core, platform, action, run)


_jobs: dict[str, dict] = {}
_JOB_KEEP = 900


def begin(core, platform: str, action: str, params: dict) -> dict:
    """Start one free read and answer at once, with a name to ask about again with ``result``.

    A read can take a minute, and the Desktop app gives a page's request thirty seconds, so the
    page's route cannot wait for it the way ``start`` does. The read runs on its own thread; it
    is still one of ``start``'s, with the same price check and the same one-at-a-time turn."""
    endpoint_for(core, platform, action)
    now = time.time()
    for name in [name for name, job in _jobs.items() if now - job["at"] > _JOB_KEEP]:
        _jobs.pop(name, None)
    name = "read-" + uuid.uuid4().hex
    job = {"platform": platform, "action": action, "at": now, "out": None, "error": None}

    def work() -> None:
        try:
            job["out"] = start(core, platform, action, params)
        except core.MonidError as exc:
            job["error"] = exc
        except Exception as exc:  # a thread has nobody to raise to: the page is told instead
            job["error"] = core.MonidError("ERROR", str(exc)[:200] or "The read failed.")

    _jobs[name] = job
    # In the request's context: it holds the folder of the profile that asked, and a new thread has none.
    threading.Thread(target=copy_context().run, args=(work,), name="monid-free-read", daemon=True).start()
    return {"runId": name, "platform": platform, "action": action, "kind": KIND[action],
            "status": "STARTING", "done": False}


def result(core, platform: str, action: str, run_id: str) -> dict:
    """Where a free read stands. Only a run of the tool it names is shown through here."""
    endpoint = endpoint_for(core, platform, action)
    if not _RUN_ID.match(run_id or ""):
        raise core.MonidError("BAD_INPUT", "That is not a run id.")
    job = _jobs.get(run_id)
    if job is not None:
        if job["platform"] != platform or job["action"] != action:
            raise core.MonidError("BAD_INPUT", "That run is not a read of this kind.")
        if job["error"] is not None:
            _jobs.pop(run_id, None)
            raise job["error"]
        if job["out"] is None:
            return {"runId": run_id, "platform": platform, "action": action, "kind": KIND[action],
                    "status": "STARTING", "done": False}
        # Finished, or handed on as a run of Monid's to keep asking about under its own id.
        _jobs.pop(run_id, None)
        return job["out"]
    if run_id in _done and _done[run_id]["platform"] == platform and _done[run_id]["action"] == action:
        return _done[run_id]
    run = core.run_detail(run_id)
    if run.get("provider") != PROVIDER or run.get("endpoint") != endpoint:
        raise core.MonidError("BAD_INPUT", "That run is not a read of this kind.")
    return _answer(core, platform, action, run)


def read(core, platform: str, action: str, params: dict, wait: float = 75) -> dict:
    """Start a free read and wait for it. For the agent tool, which answers in one call."""
    out = start(core, platform, action, params)
    deadline = time.time() + wait
    while not out.get("done") and time.time() < deadline:
        time.sleep(2)
        out = result(core, platform, action, str(out.get("runId")))
    return out


# --- Thumbnails the page cannot draw ---

_PICTURE_HOST = re.compile(r"(?:^|\.)tiktokcdn(?:-[a-z]{2})?\.com$", re.I)
_PICTURE_MAX = 3_000_000
_PICTURE_KINDS = {"image/jpeg": "image/jpeg", "image/png": "image/png", "image/webp": "image/webp"}
_pictures: dict[str, str] = {}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # an image server has no business sending us elsewhere
        return None


def picture(core, url: str) -> str:
    """A TikTok thumbnail as a picture the page can draw, as a ``data:`` address.

    TikTok serves thumbnails as HEIC, which the Desktop app's browser engine does not decode, and
    the address is signed, so asking for another format is refused. The file the page already
    asked TikTok for is fetched here instead and converted with the system's own converter
    (``sips``, on a Mac). Only https addresses on TikTok's image servers are fetched, a redirect
    is not followed, and the answer is capped in size. Nothing about the person is sent."""
    address = _https(url)
    host = (urlparse(address).hostname or "") if address else ""
    if not address or not _PICTURE_HOST.search(host):
        raise core.MonidError("BAD_INPUT", "That is not a thumbnail this can fetch.")
    if address in _pictures:
        return _pictures[address]
    request = urllib.request.Request(address, headers={"User-Agent": "Mozilla/5.0", "Accept": "image/*"})
    try:
        with urllib.request.build_opener(_NoRedirect).open(request, timeout=8) as answer:
            kind = (answer.headers.get_content_type() or "").lower()
            body = answer.read(_PICTURE_MAX + 1)
    except (urllib.error.URLError, OSError, ValueError):
        raise core.MonidError("NO_PICTURE", "The thumbnail could not be fetched.") from None
    if len(body) > _PICTURE_MAX:
        raise core.MonidError("NO_PICTURE", "The thumbnail is too large.")
    if kind in ("image/heic", "image/heif"):
        body, kind = _to_jpeg(core, body), "image/jpeg"
    if kind not in _PICTURE_KINDS:
        raise core.MonidError("NO_PICTURE", "The thumbnail is not a picture this can show.")
    if len(_pictures) > 300:
        _pictures.clear()
    _pictures[address] = f"data:{kind};base64,{base64.b64encode(body).decode('ascii')}"
    return _pictures[address]


def _to_jpeg(core, heic: bytes) -> bytes:
    converter = shutil.which("sips")
    if not converter:
        raise core.MonidError("NO_PICTURE", "This computer has nothing to convert the thumbnail with.")
    with tempfile.TemporaryDirectory(prefix="monid-thumb-") as folder:
        source, target = Path(folder) / "in.heic", Path(folder) / "out.jpg"
        source.write_bytes(heic)
        try:
            subprocess.run([converter, "-s", "format", "jpeg", "-s", "formatOptions", "82", str(source), "--out", str(target)],
                           capture_output=True, timeout=12, stdin=subprocess.DEVNULL, check=True)
            return target.read_bytes()
        except (subprocess.SubprocessError, OSError):
            raise core.MonidError("NO_PICTURE", "The thumbnail could not be converted.") from None


def status(core) -> dict:
    return {"usage": usage(core, _limits_text[0]),
            "tools": {platform: sorted(actions) for platform, actions in TOOLS.items()}}
