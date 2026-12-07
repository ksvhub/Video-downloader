import json
import os
import re
import sys
from http.client import HTTPSConnection
from pathlib import Path
from urllib.parse import urljoin, urlsplit
from zipfile import ZipFile

from PIL import ImageFile
from yt_dlp import YoutubeDL
from yt_dlp.extractor.instagram import InstagramIE
from yt_dlp.networking import Request
from yt_dlp.utils import DownloadError, ExtractorError, determine_ext


class PublicPostIE(InstagramIE):
    def _image_size(self, url):
        parser = ImageFile.Parser()
        headers = {"Range": "bytes=0-262143", "Referer": "https://www.instagram.com/"}
        with self._downloader.urlopen(Request(url, headers=headers)) as response:
            for _ in range(32):
                chunk = response.read(8192)
                if not chunk:
                    break
                parser.feed(chunk)
                if parser.image:
                    return parser.image.size
        raise ExtractorError("Could not verify an Instagram photo's resolution.", expected=True)

    def _extract_product_media(self, item):
        info = super()._extract_product_media(item)
        if info["formats"]:
            return info
        if item.get("media_type") != 1:
            raise ExtractorError("Instagram did not expose a downloadable video.", expected=True)
        # A video's thumbnails must never be treated as downloadable post photos.
        image = None
        original_area = (item.get("original_width") or 0) * (item.get("original_height") or 0)
        # Instagram can publish several sizes without dimension fields. Read only image headers.
        for candidate in reversed(info["thumbnails"]):
            w, h = candidate.get("width"), candidate.get("height")
            if not w or not h:
                w, h = self._image_size(candidate["url"])
            if image is None or w * h > image["width"] * image["height"]:
                image = {**candidate, "width": w, "height": h}
            if original_area and w * h >= original_area:
                break
        if not image:
            raise ExtractorError("Instagram did not expose the photo.", expected=True)
        ext = determine_ext(image["url"])
        if ext not in {"jpg", "jpeg", "webp", "png", "avif", "heic"}:
            raise ExtractorError("Unsupported Instagram image format.", expected=True)
        info["formats"] = [{**image, "format_id": "photo", "ext": ext, "vcodec": ext, "acodec": "none"}]
        return info

    def _extract_product(self, product_info, *args, **kwargs):
        product = product_info[0] if isinstance(product_info, list) else product_info
        if (product.get("user") or {}).get("is_private"):
            raise ExtractorError("This Instagram post is private.", expected=True)
        if product.get("media_type") == 8:
            items = product.get("carousel_media") or []
            if not items or product.get("carousel_media_count", len(items)) != len(items):
                raise ExtractorError("Instagram did not expose the whole carousel.", expected=True)
        return super()._extract_product(product_info, *args, **kwargs)


def post_permalink(url):
    parts = urlsplit(url)
    if parts.path.startswith("/share/"):
        connection = HTTPSConnection("www.instagram.com", timeout=15)
        try:
            connection.request("GET", parts.path)
            response = connection.getresponse()
            location = response.getheader("Location")
            if response.status not in {301, 302, 303, 307, 308} or not location:
                raise ValueError("Open the Instagram share link and copy the post or Reel permalink instead.")
            parts = urlsplit(urljoin(url, location))
        finally:
            connection.close()
    match = re.fullmatch(r"/(?:[A-Za-z0-9._]{1,30}/)?(p|reels?|tv)/([A-Za-z0-9_-]{1,32})/?", parts.path)
    if parts.scheme != "https" or parts.netloc not in {"www.instagram.com", "instagram.com"} or not match:
        raise ValueError("Expected a public Instagram post or Reel permalink.")
    return f"https://www.instagram.com/{match[1]}/{match[2]}/"


def download_post(url, directory):
    url = post_permalink(url)
    code = url.split("/")[-2]
    options = {
        "outtmpl": str(directory / f"Instagram-{code}-%(autonumber)02d.%(ext)s"),
        "format": "bestvideo*+bestaudio/best/bestvideo",
        "merge_output_format": "mkv",
        "quiet": True, "logtostderr": True, "noprogress": True,
        "socket_timeout": 30, "extractor_retries": 0, "retries": 1,
        "compat_opts": {"no-certifi"} if os.name == "nt" else set(),
    }
    with YoutubeDL(options, auto_init=False) as downloader:
        downloader.add_info_extractor(PublicPostIE())
        post = downloader.extract_info(url, download=True, ie_key=PublicPostIE.ie_key())

    count = len(post["entries"]) if post.get("_type") == "playlist" else 1
    files = sorted(directory.iterdir())
    if not files or len(files) != count:
        raise ValueError("Instagram did not provide every item in this post.")
    for index, file in enumerate(files, 1):
        if (file.stem != f"Instagram-{code}-{index:02d}" or not file.is_file()
                or not file.stat().st_size or file.suffix == ".part"):
            raise ValueError("Instagram returned an incomplete download.")
    if len(files) == 1:
        return files[0]
    archive = directory / f"Instagram-{code}.zip"
    with ZipFile(archive, "x") as bundle:
        for file in files:
            bundle.write(file, file.name)
    for file in files:
        file.unlink()
    return archive


if __name__ == "__main__":
    try:
        print(json.dumps(str(download_post(sys.argv[1], Path(sys.argv[2])))))
    except DownloadError as exc:
        if any(reason in str(exc).lower() for reason in ("login", "log in", "logged-in", "rate-limit", "401", "403", "429")):
            sys.exit("Instagram refused anonymous access. The post must be public and viewable without signing in.")
        sys.exit(str(exc))
    except (ValueError, OSError) as exc:
        sys.exit(str(exc))
