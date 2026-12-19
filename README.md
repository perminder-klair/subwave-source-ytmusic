# YouTube Music source for SUB/WAVE

A [SUB/WAVE](https://github.com/perminder-klair/subwave) music-source plugin that plays the tracks in your **YouTube Music playlists**. You list the playlists, and the station's library is every track in them. You don't need a music server or a YouTube account.

> **Unofficial, and for a personal station.** This plugin is not made or endorsed by YouTube or Google. Rebroadcasting YouTube Music audio breaks YouTube's terms of service. Over a public stream, it's also a public performance of copyrighted music. Use it for a station only you and your household listen to, and never on a hosted or public station. YouTube also changes how it serves audio every few months, so expect breakages (see [When it breaks](#when-it-breaks)).

## What it plays

- **Your playlists are the library.** Every track in the playlists you list, refreshed every 12 hours by default. Each playlist must be **public or unlisted**; the plugin doesn't sign in, so it can't read private playlists or Liked Music.
- **Albums are YouTube Music's own.** A track on an album is filed under that album. An uploaded video, which has no album, is filed under its playlist.
- **Requests and similar songs reach the whole catalogue.** When a listener asks for something that isn't in your playlists, search fills the gap from all of YouTube Music. A track found that way keeps its YouTube Music album and cover art. "More like this" uses YouTube Music's own radio. Both can be turned down: see *Search the whole catalogue*.
- **Lyrics, cover art, artists and top songs** come from YouTube Music too. There are no genres or years, because YouTube Music doesn't tag them, so genre-locked shows fall back to random picks.
- Audio is AAC (`.m4a`, about 128 kbps), the same stream YouTube Music's own apps play.

Track ids are YouTube's video ids, so a track keeps its tags, likes and analysis when it moves between playlists or a refresh runs.

## Install

With the SUB/WAVE CLI (compose installs):

```bash
subwave source add https://github.com/perminder-klair/subwave-source-ytmusic
```

By hand, copy `subwave-source.json` and `index.mjs` into `state/router/plugins/ytmusic/` as root, then press **Rescan plugins** in Admin → Music source (Source tab → *Don't see your server?*). The [plugin guide](https://github.com/perminder-klair/subwave/blob/main/docs/music-source-plugins.md) has the folder for each kind of install.

Then pick the **YouTube Music** card, paste your playlist links and press **Switch to YouTube Music…**. The station tests the source before switching.

## Settings

| Setting | Default | |
| --- | --- | --- |
| Playlists | | Required. YouTube Music or YouTube playlist links (`https://music.youtube.com/playlist?list=…`) or ids, separated by commas or spaces. `YTMUSIC_PLAYLISTS` in the router's environment overrides it. |
| Refresh every (hours) | 12 | Minimum 1. |
| Search the whole catalogue | On | When a search finds too few matches in your playlists, fill the rest from all of YouTube Music. Turn it off to keep requests inside your playlists. |

## How it works

- **The library** is read with [youtubei.js](https://github.com/LuanRT/YouTube.js) and saved to `state/router/data/ytmusic/library.json`. A restart answers from that copy at once, and a failed refresh keeps the last good one. The first read of a long playlist takes a minute (YouTube hands over about 100 tracks at a time); the station's connection test waits for it and shows how many tracks have been read.
- **Audio** is fetched fresh on every play, the way [yt-dlp](https://github.com/yt-dlp/yt-dlp) does it today: the plugin asks YouTube for the track as a TV client would, deciphers the URL with YouTube's player script, waits the 5 seconds YouTube now requires before a new URL will serve, then reads the file in ranges. No account and no PO token are involved. Each play starts about 5 seconds late; the station downloads tracks ahead of time, so listeners don't hear the wait.
- **Deciphering runs YouTube's own code.** The stream URLs are signed by functions in YouTube's player script, so the plugin evaluates that script inside the router, as youtubei.js requires. The router runs plugins unprivileged, but it also holds every music source's settings, so install this plugin only on a station where you accept that.

## When it breaks

YouTube changes its streaming rules often. The symptom is a source that lists your library but fails to play, and HTTP 403s from googlevideo in the router log.

0. If the router log says `not playable: LOGIN_REQUIRED (Sign in to confirm you're not a bot)`, YouTube has flagged the plugin's session, not broken streaming. The plugin starts a fresh session by itself and logs it; if YouTube still refuses, it stops asking for a while (30 seconds, doubling to 10 minutes) rather than asking on every failed play. A refusal that lasts is YouTube limiting your address: fewer plays per hour is the cure, and combining this source with another library spreads them.
1. Check whether yt-dlp still downloads on the same machine (`yt-dlp -f 140 <link>`). If it doesn't, YouTube changed something and yt-dlp will catch up first.
2. If it does, compare the `TV` client block in `src/youtube.mjs` with `tv_samsung` in yt-dlp's [`_base.py`](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/youtube/_base.py), and update youtubei.js.
3. Rebuild (`npm run build`) and run the conformance kit (below).

## Development

The plugin ships as one bundled ES module, because nothing gets installed inside the router. Sources are in `src/`; `npm run build` bundles them and youtubei.js into `index.mjs`, which is committed.

```bash
npm install
npm test           # offline unit tests
npm run build      # rebuild index.mjs (MINIFY=0 for a readable bundle)
npm run check      # rebuild and fail if index.mjs is out of date (CI runs this)
npm run conformance -- --config playlists=https://music.youtube.com/playlist?list=PLSdoVPM5WnneERBKycA1lhN_vPM6IGiAg
```

The conformance kit is SUB/WAVE's own, and it runs against the real YouTube Music, so it isn't part of CI.

## License

MIT. Bundled third-party licences are in `index.mjs.LEGAL.txt`. The music belongs to its artists and labels.
