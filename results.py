"""Turn a finished run's output into something a card can draw.

Every provider answers in its own shape. This finds the list of things in the answer, reads the
fields most lists share (a name, a rating, a price, a picture, a place on the map) and says what
kind of list it is. Nothing here is trusted: every value is cut to length and passed on as plain
text, and only https links are kept.
"""

from __future__ import annotations

import re

MAX_ITEMS = 40
MAX_TEXT = 320
MAX_COLUMNS = 6

_LIST_KEYS = ("results", "items", "data", "places", "local_results", "shopping_results", "organic_results",
              "posts", "tweets", "products", "videos", "images", "articles", "news", "reviews", "records")
_TITLE = ("name", "title", "headline", "fullName", "full_name", "displayName", "question")
_SUBTITLE = ("address", "formatted_address", "source", "location", "company", "domain", "subtitle", "channel")
_TEXT = ("text", "full_text", "content", "body", "description", "snippet", "caption", "summary")
_AUTHOR = ("author", "username", "userName", "screen_name", "handle", "user", "owner", "channelName")
_RATING = ("rating", "stars", "score", "averageRating")
_REVIEWS = ("reviewCount", "reviews", "reviews_count", "user_ratings_total", "ratingCount", "reviewsCount")
_PRICE = ("price", "extracted_price", "priceText", "amount", "salePrice")
_IMAGE = ("thumbnail", "image", "imageUrl", "image_url", "photo", "picture", "thumbnailUrl", "cover", "avatar")
_URL = ("url", "link", "product_link", "website", "permalink", "href")
_LIKES = ("likes", "likeCount", "favorite_count", "likesCount", "upvotes")
_SHARES = ("retweets", "retweetCount", "shares", "shareCount", "reposts")
_VIEWS = ("views", "viewCount", "impressions", "playCount")
_DATE = ("date", "createdAt", "created_at", "publishedAt", "timestamp", "time")
_MEDIA = re.compile(r"^https://\S+\.(png|jpe?g|webp|gif|mp4|webm|mov)(\?\S*)?$", re.I)
_VIDEO = re.compile(r"\.(mp4|webm|mov)(\?|$)", re.I)
# Control characters and the marks that reorder text on screen. Built from code points so that
# this file holds none of those characters itself.
_CONTROL = re.compile("[" + "".join(
    f"{chr(low)}-{chr(high)}" for low, high in ((0x00, 0x08), (0x0B, 0x1F), (0x202A, 0x202E), (0x2066, 0x2069))) + "]")


def _text(value, limit: int = MAX_TEXT) -> str | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, str):
        cleaned = _CONTROL.sub("", value).strip()
        if not cleaned:
            return None
        return cleaned[:limit] + ("…" if len(cleaned) > limit else "")
    return None


def _https(value) -> str | None:
    if isinstance(value, str) and value.startswith("https://") and len(value) < 2000 and not re.search(r"\s", value):
        return value
    return None


def _number(value) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        found = re.fullmatch(r"\s*(-?\d+(?:[.,]\d+)?)\s*", value)
        if found:
            return float(found.group(1).replace(",", "."))
    return None


def _pick(item: dict, keys, convert):
    for key in keys:
        if key in item:
            value = item[key]
            if isinstance(value, dict):  # {"user": {"name": ...}}, {"price": {"value": ...}}
                value = next((value[k] for k in ("name", "value", "text", "url", "username", "userName") if k in value), None)
            value = convert(value)
            if value is not None:
                return value
    return None


def _coordinates(item: dict):
    pairs = (("latitude", "longitude"), ("lat", "lng"), ("lat", "lon"), ("lat", "long"))
    for holder in (item, item.get("gps_coordinates"), item.get("location"), item.get("coordinates"), item.get("geo")):
        if not isinstance(holder, dict):
            continue
        for lat_key, lng_key in pairs:
            lat, lng = _number(holder.get(lat_key)), _number(holder.get(lng_key))
            if lat is not None and lng is not None and -90 <= lat <= 90 and -180 <= lng <= 180 and (lat or lng):
                return lat, lng
    return None


def find_list(output, depth: int = 0):
    """The list of records in an answer: a well-known key first, else the longest list of objects."""
    if isinstance(output, list):
        return output if output and all(isinstance(i, dict) for i in output[:5]) else None
    if not isinstance(output, dict) or depth > 3:
        return None
    for key in _LIST_KEYS:
        found = find_list(output.get(key), depth + 1) if key in output else None
        if found:
            return found
    best = None
    for value in output.values():
        found = find_list(value, depth + 1)
        if found and (best is None or len(found) > len(best)):
            best = found
    return best


_MEDIA_KEY = re.compile(r"(image|img|photo|picture|thumbnail|video|clip|render|preview)", re.I)
_VIDEO_KEY = re.compile(r"(video|clip)", re.I)
_NOT_MEDIA = re.compile(r"\.(glb|gltf|fbx|obj|usdz|stl|zip|json|pdf|mp3|wav)(\?|$)", re.I)
_LINK_KEY = re.compile(r"(^|_)(url|uri|src|link|href)$", re.I)


def find_media(output, found: list | None = None, depth: int = 0, key: str = "") -> list[dict]:
    """Pictures and video in an answer: links that end in a media type, and links under a key
    that names one (a signed link often has no file ending)."""
    found = [] if found is None else found
    # Chat-style image models nest the link deep: output.choices[0].message.content[0].image.
    if len(found) >= 24 or depth > 10:
        return found
    if isinstance(output, str):
        link = _https(output)
        named = bool(_MEDIA_KEY.search(key)) and not _NOT_MEDIA.search(output)
        if link and (_MEDIA.match(link) or named) and all(m["url"] != link for m in found):
            found.append({"url": link, "video": bool(_VIDEO.search(link)) or (bool(_VIDEO_KEY.search(key)) and not _MEDIA.match(link))})
    elif isinstance(output, dict):
        # A file described beside its link: {"download_link": "https://…", "content_type": "image/png"}.
        kind = str(output.get("content_type") or output.get("mime_type") or "").lower()
        if kind.startswith(("image/", "video/")):
            for value in output.values():
                link = _https(value)
                if link and len(found) < 24 and all(m["url"] != link for m in found):
                    found.append({"url": link, "video": kind.startswith("video/")})
            return found
        for name, value in output.items():
            # "url" inside {"image": {"url": ...}} is still a picture, and so is "download_link".
            carries = _MEDIA_KEY.search(str(name)) or not _LINK_KEY.search(str(name))
            find_media(value, found, depth + 1, str(name) if carries else key)
    elif isinstance(output, list):
        for value in output[:60]:
            find_media(value, found, depth + 1, key)
    return found


def _normalize(item: dict) -> dict:
    row = {
        "title": _pick(item, _TITLE, lambda v: _text(v, 160)),
        "subtitle": _pick(item, _SUBTITLE, lambda v: _text(v, 160)),
        "text": _pick(item, _TEXT, _text),
        "author": _pick(item, _AUTHOR, lambda v: _text(v, 80)),
        "rating": _pick(item, _RATING, _number),
        "reviews": _pick(item, _REVIEWS, _number),
        "price": _pick(item, _PRICE, lambda v: _text(v, 40)),
        "image": _pick(item, _IMAGE, _https),
        "url": _pick(item, _URL, _https),
        "likes": _pick(item, _LIKES, _number),
        "shares": _pick(item, _SHARES, _number),
        "views": _pick(item, _VIEWS, _number),
        "date": _pick(item, _DATE, lambda v: _text(v, 40)),
        "category": _pick(item, ("category", "type", "kind"), lambda v: _text(v, 60)),
    }
    if item.get("permanentlyClosed") is True or item.get("permanently_closed") is True:
        row["closed"] = True
    where = _coordinates(item)
    if where:
        row["lat"], row["lng"] = where
    if row["rating"] is not None and not 0 <= row["rating"] <= 10:
        row["rating"] = None
    return {key: value for key, value in row.items() if value is not None}


def _table(records: list[dict]):
    counts: dict[str, int] = {}
    for record in records:
        for key, value in record.items():
            if _text(value, 10) is not None:
                counts[key] = counts.get(key, 0) + 1
    columns = [key for key, _ in sorted(counts.items(), key=lambda kv: -kv[1])][:MAX_COLUMNS]
    order = {key: index for index, key in enumerate(records[0].keys())} if records else {}
    columns.sort(key=lambda key: order.get(key, 99))
    rows = [[_text(record.get(column), 120) or "" for column in columns] for record in records]
    return [_text(column, 40) or "" for column in columns], rows


def _facts(output, prefix: str = "", out: list | None = None, depth: int = 0) -> list[list[str]]:
    """An answer with no list in it, as name and value pairs."""
    out = [] if out is None else out
    if len(out) >= 24 or depth > 3:
        return out
    if isinstance(output, dict):
        for key, value in output.items():
            _facts(value, f"{prefix}.{key}" if prefix else str(key), out, depth + 1)
    elif isinstance(output, list):
        for index, value in enumerate(output[:6]):
            _facts(value, f"{prefix}[{index}]", out, depth + 1)
    else:
        text = _text(output, 200)
        if text is not None and len(out) < 24:
            out.append([_text(prefix, 80) or "value", text])
    return out


def view(output) -> dict:
    """What to draw for a run's output: ``kind`` plus the rows for it."""
    records = find_list(output)
    media = find_media(output) if not records or len(records) <= 8 else []
    if not records:
        if media:
            return {"kind": "media", "media": media, "total": len(media)}
        return {"kind": "facts", "facts": _facts(output), "total": 0}

    total = len(records)
    records = [r for r in records[:MAX_ITEMS] if isinstance(r, dict)]
    items = [_normalize(r) for r in records]
    share = lambda key: sum(1 for i in items if key in i) / max(1, len(items))  # noqa: E731

    if share("lat") >= 0.5 and share("title") >= 0.5:
        kind = "places"
    elif share("image") >= 0.6 and share("price") >= 0.5:
        kind = "products"
    elif media and share("title") < 0.5 and share("text") < 0.5:
        return {"kind": "media", "media": media, "total": len(media)}
    elif share("text") >= 0.6 and (share("author") >= 0.4 or share("likes") >= 0.4):
        kind = "posts"
    elif share("title") >= 0.7 and (share("image") >= 0.6 or share("text") >= 0.6 or share("url") >= 0.6):
        kind = "cards"
    elif share("image") >= 0.7 and share("title") < 0.5 and share("text") < 0.5:
        # A list of pictures with nothing to read beside them (a photo search): show the pictures.
        pictures = [{"url": i["image"], "video": False} for i in items if "image" in i][:24]
        return {"kind": "media", "media": pictures, "total": total}
    else:
        kind = "table"

    out = {"kind": kind, "items": items, "total": total, "truncated": total > len(items)}
    columns, rows = _table(records)
    out["columns"], out["rows"] = columns, rows
    return out
