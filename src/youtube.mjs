// YouTube Music through youtubei.js: playlists, single tracks, up-next,
// lyrics and search, mapped to the plugin's loose objects. Audio comes from
// YouTube's TV client, the way yt-dlp gets it (see streamUrl).

import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Innertube, Log, Platform, UniversalCache } from 'youtubei.js';

Log.setLevel(Log.Level.NONE);
// youtubei.js runs the player script's signature code through this hook.
Platform.shim.eval = async (data) => new Function(data.output)();

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const AAC_ITAG = 140;

export const isVideoId = (id) => typeof id === 'string' && VIDEO_ID_RE.test(id);

// The client yt-dlp gets audio from: a Samsung TV. Its URLs need the player
// script's signature and n deciphering, but no PO token. Kept in step with
// yt-dlp's INNERTUBE_CLIENTS['tv_samsung']; when YouTube breaks streaming,
// compare these first.
const TV = {
  id: '7',
  client: {
    clientName: 'TVHTML5',
    clientVersion: '5.20260707',
    deviceMake: 'Samsung',
    deviceModel: 'UKS9800',
    userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1',
    osName: 'Tizen',
    osVersion: '2.4.0',
    hl: 'en',
  },
};

// googlevideo refuses a URL for a few seconds after handing it out (yt-dlp
// sleeps 5 s too), stalls a request with no Range header, and is safest with
// ranges of 10 MiB or less.
export const URL_READY_MS = 5000;
export const CHUNK_BYTES = 10 << 20;

/**
 * A client's Range header against a file of `size` bytes → the inclusive byte
 * span to send, or undefined for "the whole file". Unsatisfiable → null.
 */
export function parseRange(range, size) {
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The bytes start..end (inclusive) of a stream URL as one stream, fetched in
 * ranges of at most CHUNK_BYTES. Waits until the URL is ready, and requests
 * the first range before returning, so a refused URL throws here instead of
 * mid-stream.
 */
export async function chunkedBody(fetchFn, { url, readyAt }, start, end) {
  if (readyAt > Date.now()) await sleep(readyAt - Date.now());
  const controller = new AbortController();
  const get = async (from) => {
    const to = Math.min(from + CHUNK_BYTES - 1, end);
    const res = await fetchFn(url, { headers: { Range: `bytes=${from}-${to}` }, signal: controller.signal });
    // Only a 206 for the span asked is safe to pass on: a 200 (the whole
    // file) or a different span would break the content-length already sent.
    const served = /^bytes (\d+)-/.exec(res.headers.get('content-range') ?? '');
    if (res.status !== 206 || (served && Number(served[1]) !== from)) {
      await res.body?.cancel();
      throw new Error(`googlevideo answered HTTP ${res.status}${served ? ` from byte ${served[1]}, not ${from}` : ''}`);
    }
    return { reader: res.body.getReader(), to };
  };
  let current = await get(start);
  return new ReadableStream({
    async pull(out) {
      for (;;) {
        const { done, value } = await current.reader.read();
        if (!done) return out.enqueue(value);
        if (current.to >= end) return out.close();
        current = await get(current.to + 1);
      }
    },
    cancel() {
      controller.abort();
    },
  });
}

/**
 * A playlist link or id → the bare id. Accepts music.youtube.com and
 * youtube.com links, `VL…` browse ids and plain ids.
 */
export function parsePlaylistId(input) {
  const s = String(input ?? '').trim();
  if (!s) return undefined;
  let id = s;
  if (/^https?:\/\//i.test(s)) {
    try {
      id = new URL(s).searchParams.get('list') ?? '';
    } catch {
      return undefined;
    }
  }
  if (id.startsWith('VL')) id = id.slice(2);
  return /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : undefined;
}

/** The "Playlists" setting → unique playlist ids, in order. */
export function parsePlaylistList(value) {
  const ids = String(value ?? '')
    .split(/[\s,]+/)
    .map(parsePlaylistId)
    .filter(Boolean);
  return [...new Set(ids)];
}

/** A thumbnail URL at roughly `size` pixels, where the host lets us ask. */
export function sizedThumb(url, size) {
  if (!url) return undefined;
  const px = Math.max(60, Math.min(1200, Math.round(size) || 300));
  // googleusercontent / ggpht art: …=w120-h120-l90-rj
  if (/googleusercontent\.com|ggpht\.com/.test(url)) return url.replace(/=w\d+-h\d+[^/]*$/, `=w${px}-h${px}-l90-rj`);
  return url;
}

const text = (t) => (t == null ? undefined : String(t).trim() || undefined);

function bestThumb(thumbnail) {
  const list = thumbnail?.contents ?? (Array.isArray(thumbnail) ? thumbnail : []);
  return [...list].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;
}

/**
 * A track from a playlist row, an up-next row or a search result → a Song
 * plus its thumbnail. `fallbackAlbum` is used when the row has no album (an
 * uploaded video rather than an album track): the playlist stands in.
 */
export function mapTrack(row, fallbackAlbum) {
  const id = row.id ?? row.video_id;
  if (!isVideoId(id)) return undefined;
  const people = (row.artists?.length ? row.artists : row.authors) ?? (row.author ? [row.author] : []);
  const artists = people.filter((a) => a?.name).map((a) => ({ id: a.channel_id || undefined, name: String(a.name) }));
  const credited = artists.filter((a) => a.id);
  const album = row.album?.id ? { id: row.album.id, name: text(row.album.name) ?? 'Unknown album' } : fallbackAlbum;
  const explicit = row.badges?.some((b) => /explicit/i.test(b?.label ?? ''));
  return {
    song: {
      id,
      title: text(row.title) ?? id,
      artist: artists.map((a) => a.name).join(', ') || undefined,
      artistId: credited[0]?.id,
      artists: credited.length ? credited : undefined,
      album: album?.name,
      albumId: album?.id,
      coverArt: album?.id ?? id,
      duration: row.duration?.seconds || undefined,
      contentType: 'audio/mp4',
      suffix: 'm4a',
      ...(explicit ? { explicitStatus: 'explicit' } : {}),
    },
    thumb: bestThumb(row.thumbnail),
  };
}

// YouTube flags a session (its visitor id) after enough audio requests and
// answers every play with LOGIN_REQUIRED, "Sign in to confirm you're not a
// bot". The session is saved in the cache folder, so a restart alone keeps the
// flagged one. A new session plays again, so the first such refusal drops the
// saved session and asks once more with a fresh one.
//
// What a fresh session cannot cure must not be hammered: the mixer asks for
// the next track about once a second while plays fail, and each ask used to go
// to YouTube. A refusal that survives the fresh session starts a hold (30 s,
// doubling to 10 min) during which plays fail at once without asking, and a
// fresh session is tried at most once every five minutes.

/** Is this player answer YouTube refusing the session, not the video? (An age gate is LOGIN_REQUIRED too.) */
export function isSessionRefusal(playability) {
  return playability?.status === 'LOGIN_REQUIRED' && /\bbot\b/i.test(playability.reason ?? '');
}

export function refusalGate({ resetEveryMs = 5 * 60_000, firstHoldMs = 30_000, maxHoldMs = 10 * 60_000 } = {}) {
  let holdMs = 0;
  let heldUntil = 0;
  let lastReset = -Infinity;
  return {
    /** Milliseconds left of a hold, or 0 when YouTube may be asked. */
    held: (now) => Math.max(0, heldUntil - now),
    /** May a fresh session be tried now? Marks it tried. */
    takeReset(now) {
      if (now - lastReset < resetEveryMs) return false;
      lastReset = now;
      return true;
    },
    /** A refusal the fresh session did not cure: start or lengthen the hold. Returns its length. */
    refused(now) {
      holdMs = holdMs ? Math.min(holdMs * 2, maxHoldMs) : firstHoldMs;
      heldUntil = now + holdMs;
      return holdMs;
    },
    played() {
      holdMs = 0;
      heldUntil = 0;
    },
  };
}

const SESSION_FILE = 'innertube_session_data';

export function youtube({ cacheDir, fetch: fetchFn = fetch, log }) {
  let client = null;
  let renewing = null;
  const gate = refusalGate();

  /** Drop the saved session and start a new one; concurrent plays share one renewal. */
  function freshSession() {
    renewing ??= (async () => {
      client = null;
      await rm(join(cacheDir, SESSION_FILE), { force: true }).catch(() => {});
      await yt();
    })().finally(() => (renewing = null));
    return renewing;
  }

  async function yt() {
    client ??= Innertube.create({ cache: new UniversalCache(true, cacheDir) }).catch((err) => {
      client = null;
      throw err;
    });
    return client;
  }

  return {
    /** Every track in a playlist, following continuations. `onProgress` gets the tracks read so far. */
    async playlist(id, maxTracks = 5000, onProgress) {
      const api = await yt();
      let page = await api.music.getPlaylist(id);
      const name = text(page.header?.title?.toString()) ?? id;
      const fallback = { id, name };
      const tracks = [];
      for (;;) {
        for (const row of page.items ?? []) {
          const t = mapTrack(row, fallback);
          if (t) tracks.push(t);
        }
        onProgress?.(tracks.length);
        if (!page.has_continuation || tracks.length >= maxTracks) break;
        page = await page.getContinuation();
      }
      return { id, name, tracks };
    },

    /** One track by video id, or undefined when YouTube has no such video. */
    async track(videoId) {
      const api = await yt();
      let info;
      try {
        info = await api.music.getInfo(videoId);
      } catch (err) {
        if (/unavailable|not found|invalid/i.test(err?.message ?? '')) return undefined;
        throw err;
      }
      const b = info.basic_info;
      if (!b?.id) return undefined;
      const author = text(b.author)?.replace(/ - Topic$/, '');
      return {
        song: {
          id: b.id,
          title: text(b.title) ?? b.id,
          artist: author,
          artistId: b.channel_id || undefined,
          coverArt: b.id,
          duration: b.duration || undefined,
          contentType: 'audio/mp4',
          suffix: 'm4a',
        },
        thumb: bestThumb(b.thumbnail),
      };
    },

    /**
     * A catalogue album by its MPRE… browse id, or undefined when YouTube
     * has no such album. Album rows carry no artist or art of their own, so
     * both come from the album's header.
     */
    async album(browseId) {
      const api = await yt();
      let page;
      try {
        page = await api.music.getAlbum(browseId);
      } catch (err) {
        // An unknown id gets an empty page: youtubei.js says "No contents found".
        if (/no contents found|not found|invalid|status code 40[04]/i.test(err?.message ?? '')) return undefined;
        throw err;
      }
      const h = page.header;
      const name = text(h?.title?.toString());
      if (!name) return undefined;
      const people = (h.strapline_text_one?.runs ?? h.author?.runs ?? [])
        .filter((r) => r.endpoint?.payload?.browseId?.startsWith('UC'))
        .map((r) => ({ id: r.endpoint.payload.browseId, name: String(r.text) }));
      const thumb = bestThumb(h.thumbnail);
      const tracks = (page.contents ?? [])
        .map((row) => mapTrack(row, { id: browseId, name }))
        .filter(Boolean)
        .map((t) => {
          if (!t.song.artist && people.length) {
            t.song.artist = people.map((p) => p.name).join(', ');
            t.song.artistId = people[0].id;
            t.song.artists = people;
          }
          return { song: t.song, thumb: t.thumb ?? thumb };
        });
      return { id: browseId, name, artist: people.map((p) => p.name).join(', ') || undefined, artistId: people[0]?.id, thumb, tracks };
    },

    /** YouTube Music's own radio for a track, minus the track itself. */
    async upNext(videoId) {
      const api = await yt();
      const panel = await api.music.getUpNext(videoId, true);
      return (panel.contents ?? []).map((row) => mapTrack(row)).filter((t) => t && t.song.id !== videoId);
    },

    async searchSongs(query, limit) {
      const api = await yt();
      const res = await api.music.search(query, { type: 'song' });
      return (res.songs?.contents ?? [])
        .map((row) => mapTrack(row))
        .filter(Boolean)
        .slice(0, limit);
    },

    /** Lyric lines, or null when the track has none. */
    async lyrics(videoId) {
      const api = await yt();
      try {
        const shelf = await api.music.getLyrics(videoId);
        const body = text(shelf?.description?.toString());
        return body ? body.split(/\r?\n/) : null;
      } catch {
        return null;
      }
    },

    /**
     * A playable AAC URL for a video, its size, and when googlevideo will
     * start serving it. undefined when YouTube has no such video.
     */
    async streamUrl(videoId) {
      const left = gate.held(Date.now());
      if (left) throw new Error(`YouTube is refusing this station's session; not asking again for ${Math.ceil(left / 1000)}s`);
      let { api, player } = await this.player(videoId);
      if (isSessionRefusal(player.playabilityStatus)) {
        if (gate.takeReset(Date.now())) {
          log?.warn('YouTube refused the session (bot check): starting a fresh one');
          await freshSession();
          ({ api, player } = await this.player(videoId));
        }
        if (isSessionRefusal(player.playabilityStatus)) {
          const hold = gate.refused(Date.now());
          log?.warn(`YouTube still refuses the session: holding plays for ${hold / 1000}s`);
          throw new Error(`not playable: LOGIN_REQUIRED (${player.playabilityStatus.reason}); holding plays for ${hold / 1000}s`);
        }
      }
      const { status, reason } = player.playabilityStatus ?? {};
      if (status === 'ERROR') return undefined; // no such video
      if (status !== 'OK') throw new Error(`not playable: ${status}${reason ? ` (${reason})` : ''}`);
      gate.played();
      const audio = (player.streamingData?.adaptiveFormats ?? []).filter((f) => f.mimeType?.startsWith('audio/mp4'));
      const format = audio.find((f) => f.itag === AAC_ITAG) ?? audio[0];
      const size = Number(format?.contentLength);
      if (!format || !size) throw new Error('no AAC audio for this track');
      const url = await api.session.player.decipher(format.url, format.signatureCipher, format.cipher);
      return { url, size, readyAt: Date.now() + URL_READY_MS };
    },

    /** YouTube's player answer for a video, asked as the TV client, with the session it was asked on. */
    async player(videoId) {
      const api = await yt();
      const visitorData = api.session.context.client.visitorData;
      const res = await fetchFn('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': TV.client.userAgent,
          'x-youtube-client-name': TV.id,
          'x-youtube-client-version': TV.client.clientVersion,
          'x-goog-visitor-id': visitorData,
          origin: 'https://www.youtube.com',
        },
        body: JSON.stringify({
          context: { client: { ...TV.client, visitorData } },
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
          playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS', signatureTimestamp: api.session.player?.signature_timestamp } },
        }),
      });
      if (!res.ok) throw new Error(`YouTube player request answered HTTP ${res.status}`);
      return { api, player: await res.json() };
    },
  };
}
