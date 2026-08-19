# webosradar

> **Status:** this approach was ported to PHP/GD and submitted as a PR against
> [webOSArchive/maps-proxy](https://github.com/webOSArchive/maps-proxy/pull/1),
> to reuse that proxy's existing OSM tile fetching/caching and hosting rather
> than standing up a second always-on Node service. This repo is kept as
> reference (and a fallback if that PR doesn't land) — the Node code here
> still works standalone, it's just not the current deployment plan.

Composites a live weather radar overlay onto a real map basemap and serves it
as a flat image, for any lat/lon on Earth. Built to give a legacy webOS app
("World Today", a revived USA TODAY app for the HP TouchPad) real animated
radar outside the US — NWS's `radar.weather.gov` only covers US locations, and
there's no free API that hands back a pre-composited "map image" for
anywhere else. This does that compositing itself instead.

## What it does

- `GET /map.png?lat=<lat>&lon=<lon>` — a single flat PNG: OSM street map
  basemap with the latest radar frame composited on top, 512x512, centered
  exactly on the given point.
- `GET /map.gif?lat=<lat>&lon=<lon>` — the same, animated: an animated GIF
  looping the last 13 radar frames (~2 hours of real time, 10-min intervals,
  300ms/frame).
- `GET /geocode?place=<name>` — convenience pass-through to Open-Meteo's free
  geocoder (name → lat/lon), for manual testing without a client that
  already has coordinates.
- `GET /health` — plain 200 OK, for uptime/load-balancer checks.
- `GET /` — a tiny browser preview page (defaults to Rome) for eyeballing
  output without a device.

Radar data comes from [RainViewer](https://www.rainviewer.com/api.html)
(free, no API key, but **personal/non-commercial + attribution required per
their terms** — see Licensing below). Basemap tiles come from
`tile.openstreetmap.org`.

## Why this exists / how it works

Full writeup of the approaches that were tried and rejected (RainViewer's
raw tiles have no basemap of their own — just unlabeled color blobs without
something under them; wsrv.nl/images.weserv.nl can't composite two images;
etc.) plus the two real bugs that shaped the current approach — a
tile-boundary centering bug, and a `sharp` 0.33.5 quirk where chaining
`.composite().extract()` in one pipeline silently ignores the extract
offset — is worth asking Alan for (it lived in his working notes during
development, not copied in here since it also covers unrelated
project-specific context).

Short version: fetching a single basemap+radar tile pair for the searched
point isn't enough to guarantee it lands anywhere near the center of the
output image (confirmed visually: Los Angeles landed near a corner). This
fetches a 3x3 grid of tiles around the point (one tile of margin on every
side), composites basemap+radar per-tile, stitches into one canvas, then
crops an exact 512x512 pixel window centered on the point's precise
sub-tile position.

## Running it

```sh
npm install
node server.js        # listens on :8787 (override with PORT env var)
```

No database, no config file, no API keys needed for the defaults as shipped.

## Deploying it

`Dockerfile` included — `sharp`/`gifenc` are native/Node-runtime
dependencies, so this needs an actual always-on Node process (a container,
a VPS, a Fly.io/Render-style app) rather than a serverless/edge function
(no filesystem or native-module support on platforms like Cloudflare
Workers).

```sh
docker build -t webosradar .
docker run -p 8787:8787 webosradar
```

## Caching

In-process, in-memory, TTL-based (no external cache store):

| What | TTL | Why |
|---|---|---|
| OSM basemap tiles | 24h | Same tile rarely changes on this timescale |
| RainViewer radar tiles | 30min | Keyed by frame timestamp, so a cached entry is always for the exact right frame |
| RainViewer frame list (`weather-maps.json`) | 2min | Matches their ~10min refresh cadence with margin |

This exists mainly to stay well under OSM's tile usage policy and avoid
redundant RainViewer fetches — a static-then-animated load of the same
location, or two people searching the same city minutes apart, share cached
tiles instead of re-fetching everything.

## Known limitations / open questions for whoever hosts this

- **OSM tile usage policy** — hitting `tile.openstreetmap.org` directly is
  fine at low volume with the caching above, but their usage policy
  discourages it at real scale. A paid basemap tier (MapTiler, Stadia
  Maps, Thunderforest) or an existing basemap proxy you already run would
  be a safer long-term source if traffic grows.
- **RainViewer's license** is personal/educational use with attribution —
  worth a re-check if this ends up serving more than a small
  hobbyist/community audience.
- **No auth, no rate limiting** — anyone who can reach this can request any
  lat/lon. Fine behind a webOS-app-only consumer with light traffic; add a
  key/rate-limit if it's exposed more broadly.
- **No persistent storage** — everything is rebuilt from upstream + the
  in-memory cache. A restart loses all cached tiles (cheap to warm back up,
  not a correctness issue).
