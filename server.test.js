'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createServer, parseMediaLink } = require('./server');

const video = 'https://www.youtube.com/watch?v=abcdefghijk';

test('accepts individual YouTube URLs and rejects other addresses', () => {
  for (const url of [video, 'https://youtu.be/abcdefghijk', 'https://youtube.com/shorts/abcdefghijk']) {
    assert.deepEqual(parseMediaLink(url), { platform: 'youtube', url });
  }
  for (const url of ['https://youtube.com.evil.test/watch?v=abcdefghijk', 'https://youtube.com/playlist?list=abc', 'http://youtu.be/abcdefghijk', 'https://youtube.com/watch?v=bad', null]) {
    assert.equal(parseMediaLink(url), null);
  }
});

test('recognizes individual Instagram posts, strips tracking, and excludes other links', () => {
  for (const [link, target] of [
    ['https://instagram.com/p/Post_123/?img_index=2', 'p/Post_123'],
    ['https://www.instagram.com/reel/Video-1/?igsh=abc', 'reel/Video-1'],
    ['https://www.instagram.com/creator/reels/Video-1/', 'reel/Video-1'],
    ['https://www.instagram.com/share/reel/Abc_12/?x=1', 'share/reel/Abc_12']
  ]) {
    assert.deepEqual(parseMediaLink(link), { platform: 'instagram', url: `https://www.instagram.com/${target}/` });
  }
  for (const link of ['https://instagram.com/creator/', 'https://instagram.com/stories/creator/123/',
    'https://instagram.com/p/', 'https://instagram.com/p/id/extra', 'https://other.invalid/p/id',
    'https://instagram.com.other.invalid/p/id', 'https://me@instagram.com/p/id', 'https://instagram.com:8443/p/id']) {
    assert.equal(parseMediaLink(link), null);
  }
});

test('routes an Instagram post through the download API and preserves the single-job limit', async t => {
  const directories = [];
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const server = createServer({
    check(platform) { assert.equal(platform, 'instagram'); },
    async download(media, directory) {
      directories.push(directory);
      assert.deepEqual(media, { platform: 'instagram', url: 'https://www.instagram.com/p/TestPost/' });
      await wait;
      const file = path.join(directory, 'test video.mkv');
      await fs.writeFile(file, 'sample video');
      return file;
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    for (const directory of directories) await fs.rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, extra = {}) => fetch(`${base}/api/download`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body)
  });
  assert.equal((await fetch(base)).status, 200);
  assert.equal((await post({ url: 'https://example.com' })).status, 400);
  assert.equal((await post({ url: video }, { Origin: 'https://evil.test' })).status, 403);
  const first = await post({ url: 'https://instagram.com/p/TestPost/?igsh=abc' });
  assert.equal(first.status, 202);
  const { id } = await first.json();
  assert.equal((await post({ url: video })).status, 409);
  assert.equal((await (await fetch(`${base}/api/download/${id}`)).json()).status, 'downloading');
  release();
  let result;
  for (let i = 0; i < 50; i++) {
    result = await (await fetch(`${base}/api/download/${id}`)).json();
    if (result.status !== 'downloading') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(result.status, 'ready');
  const response = await fetch(`${base}/api/download/${id}/file`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /test%20video\.mkv/);
  assert.equal(await response.text(), 'sample video');
  assert.equal(await (await fetch(`${base}/api/download/${id}/file`)).text(), 'sample video');
});

test('reports missing dependencies before starting a job', async t => {
  const server = createServer({ check() { throw new Error('Missing yt-dlp'); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/download`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: video })
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Missing yt-dlp/);
});

test('exposes YouTube transfer progress only while a download is running', async t => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let directory;
  const server = createServer({
    check() { return 'python'; },
    async download(media, dir, report) {
      directory = dir;
      report('Downloading video and audio: 42%');
      await wait;
      throw new Error("HTTPSConnectionPool(host='cdn.example', port=443): Read timed out. Giving up after 2 retries");
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    release();
    await new Promise(resolve => server.close(resolve));
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/download`;
  const start = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: video }) });
  const { id } = await start.json();
  const status = () => fetch(`${base}/${id}`).then(r => r.json());
  assert.match((await status()).progress, /42%/);
  release();
  const failure = await status();
  assert.equal(failure.status, 'error');
  assert.equal(failure.progress, undefined);
  assert.match(failure.error, /YouTube.*try the download again/i);
  assert.doesNotMatch(failure.error, /HTTPSConnectionPool|cdn\.example/);
});
