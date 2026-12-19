// Offline tests for the parts that don't need YouTube. The live contract is
// checked by `npm run conformance` (see the README).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildIndex } from '../src/index.mjs';
import { CHUNK_BYTES, chunkedBody, isSessionRefusal, mapTrack, parsePlaylistId, parsePlaylistList, parseRange, refusalGate, sizedThumb } from '../src/youtube.mjs';

test('playlist links and ids', () => {
  assert.equal(parsePlaylistId('https://music.youtube.com/playlist?list=PLSdoVPM5WnneERBKycA1lhN_vPM6IGiAg'), 'PLSdoVPM5WnneERBKycA1lhN_vPM6IGiAg');
  assert.equal(parsePlaylistId('https://www.youtube.com/watch?v=abcdefghijk&list=OLAK5uy_kNhM2yaBTOVwrcZJepB1C9P3-n5'), 'OLAK5uy_kNhM2yaBTOVwrcZJepB1C9P3-n5');
  assert.equal(parsePlaylistId('VLPLSdoVPM5WnneERBKycA1lhN_vPM6IGiAg'), 'PLSdoVPM5WnneERBKycA1lhN_vPM6IGiAg');
  assert.equal(parsePlaylistId('https://music.youtube.com/watch?v=abcdefghijk'), undefined);
  assert.equal(parsePlaylistId('nope'), undefined);
  assert.deepEqual(parsePlaylistList('PLaaaaaaaaaa, https://music.youtube.com/playlist?list=PLbbbbbbbbbb\nPLaaaaaaaaaa'), ['PLaaaaaaaaaa', 'PLbbbbbbbbbb']);
});

test('ranges', () => {
  assert.equal(parseRange(undefined, 100), undefined);
  assert.equal(parseRange('bytes=-', 100), undefined);
  assert.deepEqual(parseRange('bytes=10-19', 100), { start: 10, end: 19 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-5', 100), { start: 95, end: 99 });
  assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), null);
});

test('thumbnails are resized where the host allows it', () => {
  assert.equal(sizedThumb('https://lh3.googleusercontent.com/abc=w120-h120-l90-rj', 300), 'https://lh3.googleusercontent.com/abc=w300-h300-l90-rj');
  assert.equal(sizedThumb('https://i.ytimg.com/vi/x/hqdefault.jpg', 300), 'https://i.ytimg.com/vi/x/hqdefault.jpg');
  assert.equal(sizedThumb(undefined, 300), undefined);
});

const row = (id, extra = {}) => ({
  id,
  title: `Song ${id}`,
  artists: [{ name: 'Artist', channel_id: 'UCartist' }],
  duration: { seconds: 200 },
  thumbnail: { contents: [{ url: 'small', width: 60 }, { url: 'big', width: 120 }] },
  ...extra,
});

test('a playlist row becomes a song', () => {
  const { song, thumb } = mapTrack(row('aaaaaaaaaaa', { album: { id: 'MPREalbum', name: 'Album' }, badges: [{ label: 'Explicit' }] }));
  assert.equal(song.id, 'aaaaaaaaaaa');
  assert.equal(song.artistId, 'UCartist');
  assert.equal(song.albumId, 'MPREalbum');
  assert.equal(song.coverArt, 'MPREalbum');
  assert.equal(song.duration, 200);
  assert.equal(song.explicitStatus, 'explicit');
  assert.equal(thumb, 'big');
  // An uploaded video has no album: the playlist stands in.
  assert.equal(mapTrack(row('bbbbbbbbbbb'), { id: 'PLx', name: 'Mix' }).song.albumId, 'PLx');
  // Rows without a video id (continuations, shelves) are skipped.
  assert.equal(mapTrack({ title: 'x' }), undefined);
});

test('the index groups tracks and keeps first-seen dates', () => {
  const t = (id, album) => mapTrack(row(id, album ? { album } : {}), { id: 'PLmix', name: 'Mix' });
  const playlists = [
    { id: 'PLmix', name: 'Mix', tracks: [t('aaaaaaaaaaa', { id: 'MPREone', name: 'One' }), t('bbbbbbbbbbb'), t('aaaaaaaaaaa', { id: 'MPREone', name: 'One' })] },
  ];
  const lib = buildIndex(playlists, { aaaaaaaaaaa: '2020-01-01T00:00:00.000Z' });
  assert.equal(lib.songs.size, 2);
  assert.deepEqual([...lib.albums.keys()].sort(), ['MPREone', 'PLmix']);
  assert.equal(lib.albums.get('PLmix').album.name, 'Mix');
  assert.equal(lib.songs.get('aaaaaaaaaaa').created, '2020-01-01T00:00:00.000Z');
  assert.equal(lib.artists.get('UCartist').albumIds.size, 2);
});

test('chunkedBody reads a span in ranges and throws on a refused URL', async () => {
  const size = CHUNK_BYTES * 2 + 10;
  const ranges = [];
  const fakeFetch = async (_url, { headers }) => {
    ranges.push(headers.Range);
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(headers.Range).map(Number);
    return new Response(new Uint8Array(b - a + 1), { status: 206 });
  };
  const body = await chunkedBody(fakeFetch, { url: 'u', readyAt: 0 }, 5, size - 1);
  const got = (await new Response(body).arrayBuffer()).byteLength;
  assert.equal(got, size - 5);
  assert.deepEqual(ranges, [`bytes=5-${CHUNK_BYTES + 4}`, `bytes=${CHUNK_BYTES + 5}-${2 * CHUNK_BYTES + 4}`, `bytes=${2 * CHUNK_BYTES + 5}-${size - 1}`]);

  await assert.rejects(
    chunkedBody(async () => new Response('no', { status: 403 }), { url: 'u', readyAt: 0 }, 0, 9),
    /HTTP 403/,
  );
  // A whole-file 200, or a different span, would overrun the content-length already sent.
  await assert.rejects(
    chunkedBody(async () => new Response(new Uint8Array(100), { status: 200 }), { url: 'u', readyAt: 0 }, 10, 19),
    /HTTP 200/,
  );
  await assert.rejects(
    chunkedBody(async () => new Response(new Uint8Array(10), { status: 206, headers: { 'content-range': 'bytes 0-9/100' } }), { url: 'u', readyAt: 0 }, 10, 19),
    /from byte 0, not 10/,
  );
});

test('a bot check is the session being refused; an age gate is not', () => {
  assert.equal(isSessionRefusal({ status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you\u2019re not a bot' }), true);
  assert.equal(isSessionRefusal({ status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' }), false);
  assert.equal(isSessionRefusal({ status: 'OK' }), false);
  assert.equal(isSessionRefusal(undefined), false);
});

test('a refused session: one fresh session per window, then a hold that doubles to its cap', () => {
  const gate = refusalGate({ resetEveryMs: 300, firstHoldMs: 30, maxHoldMs: 100 });
  assert.equal(gate.held(0), 0);
  assert.equal(gate.takeReset(0), true);
  assert.equal(gate.takeReset(10), false, 'not a new session on every refused play');
  assert.equal(gate.refused(10), 30);
  assert.equal(gate.held(20), 20, 'plays fail without asking YouTube');
  assert.equal(gate.held(40), 0);
  assert.equal(gate.refused(40), 60);
  assert.equal(gate.refused(100), 100);
  assert.equal(gate.refused(200), 100, 'capped');
  assert.equal(gate.takeReset(300), true, 'a fresh session may be tried again after the window');
  gate.played();
  assert.equal(gate.held(201), 0, 'a play that works ends the hold');
  assert.equal(gate.refused(400), 30, 'and the next refusal starts from the first hold');
});
