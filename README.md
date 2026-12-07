# FrameDrop

A local website for saving YouTube videos and public Instagram posts you own or have permission to download. Paste a link to either platform in the same box.

- **YouTube:** saves the best available video and audio. With the Python edition of yt-dlp (included in this copy), FrameDrop fetches separate on-demand HTTP audio and video tracks simultaneously, then merges them without re-encoding. Segmented formats can fetch up to four fragments at a time. The page shows download progress; speed still depends on video size, your connection, and YouTube.
- **If YouTube stops sending data:** the bundled downloader refreshes the on-demand stream links once. It keeps completed parallel tracks and retries interrupted ones one at a time in smaller chunks, resuming partial tracks when the format and size still match. If the connection still times out, try the download again later.
- **Instagram:** saves a single photo or Reel directly. A carousel downloads as one ZIP containing numbered photos and videos in post order. FrameDrop selects the largest available photo and prefers the best video and audio streams without upscaling or re-encoding. Instagram may expose a lower resolution than the original upload.
- Instagram profiles, Stories, private posts, and posts that require a login are not supported. FrameDrop does not use browser cookies or ask for Instagram credentials.

## Requirements

- Node.js 22 or newer (also used by yt-dlp for YouTube format discovery)
- A current [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation) with JavaScript support and [FFmpeg](https://ffmpeg.org/download.html), both available on your `PATH` or installed locally as described below

On Windows, FrameDrop also looks in `.tools\bin` beside the server for `yt-dlp.exe` and `ffmpeg.exe`. This copy has a private installation there; `npm start` uses it without changing your system `PATH`. Keep `.tools` in place. The downloader uses Windows' trusted certificates to verify HTTPS connections. If using a system installation instead, open a **new terminal** after installing and check with `yt-dlp --version` and `ffmpeg -version`.

Instagram uses the Python edition of yt-dlp with a photo-post adapter. It is installed in this copy's private runtime. For a fresh installation, use Python 3.10+ and run `python -m pip install -r requirements-instagram.txt` (use `python3` on macOS/Linux, or `.\.tools\cpython\tools\python.exe` if using the private Windows runtime). YouTube can still use the standalone yt-dlp executable without Python.

## Run

From this directory, run:

```powershell
npm start
```

Open http://127.0.0.1:3000, paste a supported link, and click **Download**. Leave the server running while the file is prepared. The browser will save the finished file to your normal downloads location. Press Ctrl+C in the terminal to stop the server. Set `PORT` before starting if port 3000 is already in use.

Only one link is processed at a time. Temporary files are removed one hour after processing finishes. If the server is stopped, temporary files in your system's `video-download-*` temp folders may need manual cleanup. Access restrictions, rate limits, or platform changes can prevent a download; errors are shown on the page.
