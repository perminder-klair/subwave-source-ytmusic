// SUB/WAVE music-source plugin: YouTube Music playlists.
//
// The station's library is the tracks in the playlists you list in the
// settings. Albums are the YouTube Music albums those tracks belong to; a
// track with no album (an uploaded video) is filed under its playlist.
//
//   - Ids are YouTube's own: video ids for songs, MPRE… browse ids for
//     albums, playlist ids for playlist-albums and UC… channel ids for
//     artists. They never change, so tags, likes and analysis survive a
//     refresh or a track moving between playlists.
//   - The library is saved in the plugin's data folder and refreshed every
//     few hours, so a restart answers at once and a YouTube outage keeps
//     the last good copy.
//   - stream() asks YouTube for a fresh audio URL on every play and reads
//     it in ranges, the way yt-dlp does.
//   - Search and similar songs reach beyond the playlists into the whole
//     YouTube Music catalogue, so listener requests can play anything.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chunkedBody, isVideoId, parsePlaylistList, parseRange, sizedThumb, youtube } from './youtube.mjs';

const LIBRARY_FILE = 'library.json';

// First reads in flight, by library file and playlists. The station's
// connection test builds a throwaway instance each time it is pressed, and a
// long playlist takes longer to read than the test waits; without this every
// press started the read again. One read serves them all, and scanStatus()
// reports how far it has got.
const firstReads = new Map();
const EXTRA_LIMIT = 2000;
const ALBUM_LIMIT = 200;
const MPRE_RE = /^MPRE[A-Za-z0-9_-]+$/;

/** A Map that drops its oldest entry past `limit`. */
const bounded = (limit) => {
  const m = new Map();
  return {
    get: (k) => m.get(k),
    has: (k) => m.has(k),
    set(k, v) {
      m.delete(k);
      if (m.size >= limit) m.delete(m.keys().next().value);
      m.set(k, v);
    },
  };
};

/** @param {Array<{ id: string, name: string, tracks: Array<{ song: any, thumb?: string }> }>} playlists */
export function buildIndex(playlists, firstSeen = {}) {
  const now = new Date().toISOString();
  const songs = new Map();
  const thumbs = new Map();
  const albums = new Map();
  const artists = new Map();
  const seen = {};

  for (const pl of playlists) {
    for (const { song, thumb } of pl.tracks) {
      if (songs.has(song.id)) continue;
      const created = firstSeen[song.id] ?? now;
      seen[song.id] = created;
      const s = { ...song, created };
      songs.set(s.id, s);
      if (thumb) thumbs.set(s.id, thumb);

      const albumId = s.albumId ?? pl.id;
      if (!albums.has(albumId)) {
        albums.set(albumId, {
          album: { id: albumId, name: s.album ?? pl.name, artist: s.artist, artistId: s.artistId, coverArt: albumId, created },
          songs: [],
        });
        if (thumb) thumbs.set(albumId, thumb);
      }
      const entry = albums.get(albumId);
      entry.songs.push(s);
      if (created < entry.album.created) entry.album.created = created;

      for (const a of s.artists ?? []) {
        if (!artists.has(a.id)) artists.set(a.id, { artist: { id: a.id, name: a.name }, albumIds: new Set() });
        artists.get(a.id).albumIds.add(albumId);
      }
    }
  }
  return { songs, thumbs, albums, artists, firstSeen: seen };
}

const albumOut = (entry) => ({
  ...entry.album,
  songCount: entry.songs.length,
  duration: entry.songs.reduce((n, s) => n + (s.duration ?? 0), 0) || undefined,
});

const shuffle = (xs) => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

const lower = (s) => String(s ?? '').toLowerCase();

/** @type {import('@subwave/source-sdk').SourceFactory} */
export default (ctx) => {
  const playlistIds = parsePlaylistList(ctx.config.playlists);
  const refreshMs = Math.max(1, Number(ctx.config.refreshHours ?? 12)) * 3_600_000;
  const searchCatalogue = ctx.config.searchCatalogue !== false;
  const libraryPath = join(ctx.dataDir, LIBRARY_FILE);

  const yt = youtube({ cacheDir: join(ctx.dataDir, 'cache'), fetch: ctx.fetch, log: ctx.log });

  /** Tracks met outside the playlists (search, similar songs), so song(id) can answer for them. */
  const extra = bounded(EXTRA_LIMIT);
  /** Art for the albums of those tracks: their coverArt is the album id. */
  const albumThumbs = bounded(EXTRA_LIMIT);
  const remember = (t) => {
    if (!t) return t;
    extra.set(t.song.id, t);
    if (t.thumb && t.song.albumId && !albumThumbs.has(t.song.albumId)) albumThumbs.set(t.song.albumId, t.thumb);
    return t;
  };

  /** Catalogue albums, fetched when asked for by id; concurrent asks share one fetch. */
  const catalogueAlbums = bounded(ALBUM_LIMIT);
  function catalogueAlbum(id) {
    if (!MPRE_RE.test(id)) return Promise.resolve(undefined);
    let hit = catalogueAlbums.get(id);
    if (!hit) {
      hit = yt.album(id).then((a) => {
        if (!a) return undefined;
        const songs = a.tracks.map((t) => remember(t).song);
        if (a.thumb) albumThumbs.set(id, a.thumb);
        return { album: { id, name: a.name, artist: a.artist, artistId: a.artistId, coverArt: id }, songs };
      });
      // A failure is not cached, so the next ask tries again.
      hit.catch(() => catalogueAlbums.get(id) === hit && catalogueAlbums.set(id, undefined));
      catalogueAlbums.set(id, hit);
    }
    return hit;
  }

  let index = null;
  let builtAt = 0;
  let refreshing = null;

  async function loadSaved() {
    try {
      const saved = JSON.parse(await readFile(libraryPath, 'utf8'));
      if (saved.playlistIds?.join(',') !== playlistIds.join(',')) return { firstSeen: saved.firstSeen ?? {} };
      return saved;
    } catch {
      return undefined;
    }
  }

  const readKey = `${libraryPath}\n${playlistIds.join(',')}`;

  async function refresh(firstSeen, onProgress) {
    if (!playlistIds.length) throw new Error('no playlists set: add YouTube or YouTube Music playlist links in the settings');
    const playlists = [];
    let read = 0;
    for (const id of playlistIds) {
      try {
        const pl = await yt.playlist(id, undefined, (n) => onProgress?.(read + n));
        read += pl.tracks.length;
        playlists.push(pl);
      } catch (err) {
        throw new Error(`playlist ${id}: ${err?.message ?? err} (private playlists can't be read; make it public or unlisted)`);
      }
    }
    const next = buildIndex(playlists, firstSeen);
    if (!next.songs.size) throw new Error('the playlists have no playable tracks');
    const at = Date.now();
    await mkdir(ctx.dataDir, { recursive: true });
    const tmp = `${libraryPath}.tmp`;
    await writeFile(tmp, JSON.stringify({ playlistIds, builtAt: at, playlists, firstSeen: next.firstSeen }));
    await rename(tmp, libraryPath);
    ctx.log.info(`indexed ${next.songs.size} tracks in ${next.albums.size} albums from ${playlists.length} playlist(s)`);
    return { index: next, builtAt: at };
  }

  /** The first read of these playlists, shared with any other instance already making it. */
  function firstRead(firstSeen) {
    let read = firstReads.get(readKey);
    if (!read) {
      read = { count: 0 };
      read.promise = refresh(firstSeen, (n) => (read.count = n)).finally(() => firstReads.delete(readKey));
      firstReads.set(readKey, read);
    }
    return read.promise;
  }

  async function library() {
    if (!index) {
      const saved = await loadSaved();
      if (saved?.playlists) {
        index = buildIndex(saved.playlists, saved.firstSeen);
        builtAt = saved.builtAt ?? 0;
      } else {
        const first = await firstRead(saved?.firstSeen);
        index ??= first.index;
        builtAt ||= first.builtAt;
        return index;
      }
    }
    if (Date.now() - builtAt > refreshMs && !refreshing) {
      // Serve the saved copy and refresh behind it; a failed refresh keeps it.
      refreshing = refresh(index.firstSeen)
        .then((next) => {
          index = next.index;
          builtAt = next.builtAt;
        })
        .catch((err) => ctx.log.warn(`refresh failed, keeping the saved library: ${err?.message ?? err}`))
        .finally(() => (refreshing = null));
    }
    return index;
  }

  async function lookup(id) {
    const lib = await library();
    const s = lib.songs.get(id);
    if (s) return { song: s, thumb: lib.thumbs.get(id) };
    if (extra.has(id)) return extra.get(id);
    if (!isVideoId(id)) return undefined;
    return remember(await yt.track(id));
  }

  return {
    async song(id) {
      return (await lookup(id))?.song;
    },

    // A playlist album, or a catalogue album a search or similar-songs track belongs to.
    async album(id) {
      const hit = (await library()).albums.get(id) ?? (await catalogueAlbum(id));
      return hit && { album: albumOut(hit), songs: hit.songs };
    },

    async artist(id) {
      const lib = await library();
      const hit = lib.artists.get(id);
      if (!hit) return undefined;
      const albums = [...hit.albumIds].map((a) => albumOut(lib.albums.get(a)));
      return { artist: { ...hit.artist, albumCount: albums.length }, albums };
    },

    async artists() {
      return [...(await library()).artists.values()].map((a) => ({ ...a.artist, albumCount: a.albumIds.size }));
    },

    // YouTube Music doesn't tag tracks with genres; genre shows fall back to random picks.
    async genres() {
      return [];
    },

    async songsByGenre() {
      return [];
    },

    async albumList(type, size, offset) {
      const all = [...(await library()).albums.values()];
      if (type === 'random') return shuffle(all).slice(0, size).map(albumOut);
      if (type === 'newest') all.sort((a, b) => b.album.created.localeCompare(a.album.created) || a.album.id.localeCompare(b.album.id));
      else all.sort((a, b) => a.album.name.localeCompare(b.album.name) || a.album.id.localeCompare(b.album.id));
      return all.slice(offset, offset + size).map(albumOut);
    },

    async randomSongs(size, filter = {}) {
      // No genres or years are known, so a filtered request has no matches.
      if (filter.genre || filter.fromYear || filter.toYear) return [];
      return shuffle([...(await library()).songs.values()]).slice(0, size);
    },

    async search(query, limits) {
      const lib = await library();
      const q = lower(query).trim();
      const has = (...fields) => !q || fields.some((f) => lower(f).includes(q));
      const songs = [...lib.songs.values()].filter((s) => has(s.title, s.artist, s.album)).slice(0, limits.songCount);
      if (q && searchCatalogue && songs.length < limits.songCount) {
        try {
          const have = new Set(songs.map((s) => s.id));
          for (const t of await yt.searchSongs(query, limits.songCount)) {
            if (songs.length >= limits.songCount) break;
            if (have.has(t.song.id)) continue;
            remember(t);
            songs.push(lib.songs.get(t.song.id) ?? t.song);
          }
        } catch (err) {
          ctx.log.warn(`catalogue search failed: ${err?.message ?? err}`);
        }
      }
      return {
        artists: [...lib.artists.values()].filter((a) => has(a.artist.name)).slice(0, limits.artistCount).map((a) => a.artist),
        albums: [...lib.albums.values()].filter((a) => has(a.album.name, a.album.artist)).slice(0, limits.albumCount).map(albumOut),
        songs,
      };
    },

    // `id` may be a song or an artist; an artist's radio starts from one of their tracks.
    async similarSongs(id, count) {
      const lib = await library();
      let seed = id;
      if (!isVideoId(id) || !lib.songs.has(id)) {
        const byArtist = [...lib.songs.values()].filter((s) => s.artists?.some((a) => a.id === id));
        if (byArtist.length) seed = shuffle(byArtist)[0].id;
      }
      if (!isVideoId(seed)) return [];
      const next = await yt.upNext(seed);
      return next.slice(0, count).map((t) => lib.songs.get(t.song.id) ?? remember(t).song);
    },

    async topSongs(artistName, count) {
      const name = lower(artistName);
      const hits = await yt.searchSongs(artistName, Math.max(count * 2, 10));
      return hits
        .filter((t) => lower(t.song.artist).includes(name))
        .slice(0, count)
        .map((t) => remember(t).song);
    },

    async lyrics(id) {
      const hit = await lookup(id);
      if (!hit) return undefined;
      const lines = await yt.lyrics(id);
      return lines && { displayArtist: hit.song.artist, displayTitle: hit.song.title, lines };
    },

    // A fresh URL on every play (they expire after about six hours). The
    // plugin fetches it itself: googlevideo needs a Range on every request.
    async stream(id, { range } = {}) {
      if (!isVideoId(id)) return undefined;
      const source = await yt.streamUrl(id);
      if (!source) return undefined;
      const { size } = source;
      const headers = { 'content-type': 'audio/mp4', 'accept-ranges': 'bytes' };
      const span = parseRange(range, size);
      if (span === null) return { status: 416, body: new Uint8Array(), headers: { ...headers, 'content-range': `bytes */${size}` } };
      const { start, end } = span ?? { start: 0, end: size - 1 };
      return {
        status: span ? 206 : 200,
        body: await chunkedBody(ctx.fetch, source, start, end),
        headers: {
          ...headers,
          'content-length': String(end - start + 1),
          ...(span ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
        },
      };
    },

    // Asked with a song, album or playlist-album id.
    async coverArt(id, size) {
      const lib = await library();
      let thumb = lib.thumbs.get(id) ?? extra.get(id)?.thumb ?? albumThumbs.get(id);
      if (!thumb && isVideoId(id)) thumb = (await lookup(id))?.thumb ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
      if (!thumb && MPRE_RE.test(id)) {
        await catalogueAlbum(id);
        thumb = albumThumbs.get(id);
      }
      const url = sizedThumb(thumb, size);
      return url ? { url } : undefined;
    },

    async scanStatus() {
      // Scanning only during the first read, when there is no library to serve yet.
      const reading = index ? undefined : firstReads.get(readKey);
      return { scanning: Boolean(reading), count: index?.songs.size ?? reading?.count };
    },

    async stats() {
      const lib = await library();
      return { artists: lib.artists.size, albums: lib.albums.size, songs: lib.songs.size, genres: 0 };
    },

  };
};
