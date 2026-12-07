'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');

if (process.platform === 'win32') {
  const localBin = path.join(__dirname, '.tools', 'bin');
  if (fs.existsSync(localBin)) process.env.PATH = `${localBin}${path.delimiter}${process.env.PATH}`;
}

const MAX_BODY = 8192;
const RETENTION_MS = 60 * 60 * 1000;
const YOUTUBE_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com',
  'music.youtube.com', 'youtu.be', 'www.youtu.be'
]);
const bundledPython = path.join(__dirname, '.tools', 'cpython', 'tools', 'python.exe');
const python = process.platform === 'win32'
  ? (fs.existsSync(bundledPython) ? bundledPython : 'python') : 'python3';

function parseMediaLink(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (url.hostname === 'instagram.com' || url.hostname === 'www.instagram.com') {
      const share = /^\/share\/(?:(p|reels?)\/)?([A-Za-z0-9_-]{1,32})\/?$/.exec(url.pathname);
      if (share) return { platform: 'instagram', url: `https://www.instagram.com${url.pathname.replace(/\/?$/, '/')}` };
      const post = /^\/(?:[A-Za-z0-9._]{1,30}\/)?(p|reels?|tv)\/([A-Za-z0-9_-]{1,32})\/?$/.exec(url.pathname);
      if (!post) return null;
      const kind = post[1] === 'reels' ? 'reel' : post[1];
      return { platform: 'instagram', url: `https://www.instagram.com/${kind}/${post[2]}/` };
    }
    if (!YOUTUBE_HOSTS.has(url.hostname)) return null;
    let id;
    if (url.hostname.endsWith('youtu.be')) id = /^\/([\w-]+)\/?$/.exec(url.pathname)?.[1];
    else if (url.pathname === '/watch') id = url.searchParams.get('v');
    else id = /^\/(?:shorts|live|embed)\/([\w-]+)\/?$/.exec(url.pathname)?.[1];
    return id && /^[\w-]{11}$/.test(id) ? { platform: 'youtube', url: value } : null;
  } catch {
    return null;
  }
}

const exec = promisify(execFile);
async function checkTools(platform) {
  const instagram = platform === 'instagram';
  const required = async (command, args, label) => {
    try { await exec(command, args, { windowsHide: true, timeout: 10000 }); }
    catch (error) { throw new Error(`Missing or unavailable: ${label}. See README.md. (${error.code ?? error.message})`); }
  };
  const extractor = async () => {
    if (instagram) {
      await required(python, ['-c', 'import PIL.ImageFile, yt_dlp.extractor.instagram'], 'Instagram tools (requirements-instagram.txt)');
      return 'python';
    }
    try {
      await exec(python, ['-c', 'from yt_dlp import YoutubeDL'], { windowsHide: true, timeout: 10000 });
      return 'python';
    } catch {
      await required('yt-dlp', ['--version'], 'yt-dlp');
      return 'cli';
    }
  };
  const [engine] = await Promise.all([extractor(), required('ffmpeg', ['-version'], 'FFmpeg')]);
  return engine;
}

function downloadMedia({ platform, url }, directory, onProgress, engine) {
  return new Promise((resolve, reject) => {
    const instagram = platform === 'instagram';
    const args = instagram ? [path.join(__dirname, 'instagram_download.py'), url, directory]
      : engine === 'python' ? [path.join(__dirname, 'youtube_download.py'), url, directory, process.execPath] : [
      '--ignore-config', '--no-playlist', '--no-warnings', '--concurrent-fragments', '4',
      '--progress', '--newline', '--progress-delta', '0.5',
      '--progress-template', 'download:FD_PROGRESS Downloading stream: %(progress._percent_str)s at %(progress._speed_str)s',
      ...(process.platform === 'win32' ? ['--compat-options', 'no-certifi'] : []),
      '--js-runtimes', `node:${process.execPath}`,
      '--no-simulate', '--windows-filenames',
      '-f', 'bestvideo*+bestaudio/best',
      '--merge-output-format', 'mkv',
      '-o', path.join(directory, '%(title).120B [%(id)s].%(ext)s'),
      '--print', 'after_move:%(filepath)j', '--', url
    ];
    const command = instagram || engine === 'python' ? python : 'yt-dlp';
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 60 * 60 * 1000);
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      if (!instagram && line.startsWith('FD_PROGRESS ')) onProgress(line.slice(12, 268));
      else if (line.trim()) output = line;
    });
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-8192); });
    child.on('error', error => {
      clearTimeout(timer);
      reject(new Error(`Could not start the downloader: ${error.message}`));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('Download timed out after one hour.'));
      if (code !== 0) {
        const detail = errors.trim().split(/[\r\n]+/).pop()?.trim();
        return reject(new Error(detail || `Downloader exited with code ${code}.`));
      }
      let filename;
      try {
        filename = JSON.parse(output);
      } catch {
        return reject(new Error('The downloader did not report the final filename.'));
      }
      if (typeof filename !== 'string' || path.dirname(path.resolve(filename)) !== path.resolve(directory)) {
        return reject(new Error('The downloader did not return a valid output file.'));
      }
      resolve(path.resolve(filename));
    });
  });
}

function createServer({ check = checkTools, download = downloadMedia } = {}) {
  const jobs = new Map();
  const engines = new Map();
  let busy = false;

  function removeJob(id) {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    clearTimeout(job.cleanupTimer);
    fsp.rm(job.directory, { recursive: true, force: true }).catch(error => {
      console.error(`Failed to clean up download: ${error.message}`);
    });
  }

  function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  }

  const server = http.createServer(async (req, res) => {
    const port = server.address().port;
    if (req.headers.host !== `127.0.0.1:${port}`) return json(res, 403, { error: 'Invalid host.' });
    const origin = req.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${port}`) return json(res, 403, { error: 'Invalid origin.' });
    const pathname = new URL(req.url, `http://127.0.0.1:${port}`).pathname;

    if (req.method === 'GET' && pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff'
      });
      return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    }
    if (req.method === 'GET' && (pathname === '/style.css' || pathname === '/app.js')) {
      res.writeHead(200, {
        'Content-Type': pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
        'X-Content-Type-Options': 'nosniff'
      });
      return fs.createReadStream(path.join(__dirname, pathname.slice(1))).pipe(res);
    }
    if (req.method === 'POST' && pathname === '/api/download') {
      if (req.headers['content-type'] !== 'application/json') return json(res, 415, { error: 'Expected JSON.' });
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > MAX_BODY) return json(res, 413, { error: 'Request is too large.' });
      }
      let value;
      try { value = JSON.parse(body); } catch { return json(res, 400, { error: 'Invalid request.' }); }
      const media = parseMediaLink(value?.url);
      if (!media) return json(res, 400, { error: 'Enter a YouTube video link or a public Instagram post or Reel link.' });
      if (busy) return json(res, 409, { error: 'A download is already in progress. Please wait.' });
      busy = true;
      try {
        if (!engines.has(media.platform)) engines.set(media.platform, await check(media.platform));
      } catch (error) {
        busy = false;
        return json(res, 503, { error: error.message });
      }
      let directory;
      try { directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'video-download-')); }
      catch (error) { busy = false; return json(res, 500, { error: `Could not prepare download: ${error.message}` }); }
      const id = randomUUID();
      const job = { status: 'downloading', directory,
        progress: media.platform === 'youtube' ? 'Finding the best available YouTube streams…' : undefined };
      jobs.set(id, job);
      json(res, 202, { id });
      try {
        job.file = await download(media, directory, text => { job.progress = text; }, engines.get(media.platform));
        const stat = await fsp.stat(job.file);
        if (!stat.isFile() || stat.size === 0) throw new Error('The downloaded file is empty or unavailable.');
        job.status = 'ready';
      } catch (error) {
        engines.delete(media.platform);
        job.status = 'error';
        job.error = media.platform === 'youtube' && /\b(?:read(?: operation)?|connect(?:ion)?) timed out\b/i.test(error.message)
          ? 'YouTube stopped sending data. Check your connection and try the download again in a few minutes.'
          : error.message || 'Download failed.';
      } finally {
        busy = false;
        job.cleanupTimer = setTimeout(() => removeJob(id), RETENTION_MS);
        job.cleanupTimer.unref();
      }
      return;
    }

    const match = pathname.match(/^\/api\/download\/([0-9a-f-]{36})(\/file)?$/);
    if (req.method === 'GET' && match) {
      const job = jobs.get(match[1]);
      if (!job) return json(res, 404, { error: 'Download not found or expired.' });
      if (!match[2]) return json(res, 200, { status: job.status, error: job.error,
        progress: job.status === 'downloading' ? job.progress : undefined });
      if (job.status !== 'ready') return json(res, 409, { error: 'The file is not ready.' });
      const filename = path.basename(job.file);
      try {
        const stat = await fsp.stat(job.file);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': stat.size,
          'Content-Disposition': `attachment; filename="download${path.extname(filename).replace(/[^.a-zA-Z0-9]/g, '')}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        const stream = fs.createReadStream(job.file);
        stream.on('error', error => { console.error(error); res.destroy(error); });
        stream.pipe(res);
      } catch (error) {
        return json(res, 500, { error: `Could not read the file: ${error.message}` });
      }
      return;
    }
    json(res, 404, { error: 'Not found.' });
  });
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  const server = createServer();
  server.listen(port, '127.0.0.1', () => console.log(`Open http://127.0.0.1:${port}`));
}

module.exports = { createServer, parseMediaLink };
