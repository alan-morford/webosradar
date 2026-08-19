// Production radar-compositing server: merges an OSM basemap with a live
// RainViewer radar overlay, server-side, and serves one flat PNG (or an
// animated GIF loop of the last 13 frames) for any lat/lon. Promoted out of
// `radar-test-server/` (see ../radar.md for the feasibility writeup and the
// bugs that shaped this approach — grid-of-9-tiles centering, the sharp
// composite/extract chaining quirk, etc.) once the approach was confirmed to
// look good on-device. This version adds caching, fetch timeouts, and a
// /health endpoint so the worker can circuit-break to the old GIBS satellite
// fallback if this box is unreachable.
//
// Runs as its own always-on process (Fly.io/Render/a VPS) — `sharp`/`gifenc`
// are native/Node-runtime deps and can't run inside the Cloudflare Worker.
//
// Run with: npm install && node server.js

const http = require("http");
const sharp = require("sharp");
const { GIFEncoder, quantize, applyPalette } = require("gifenc");

const PORT = process.env.PORT || 8787;

const ZOOM = 6;
const TILE_SIZE = 256;
// See radar-test-server's server.js / radar.md "centering bug" for why this
// is 3x3 (one full tile of margin on every side) rather than a 2x2 snap.
const GRID = 3;
const OUTPUT_SIZE = 512;

const OSM_USER_AGENT = "usatoday-webos-radar/1.0 (+contact: alanmorford@gmail.com)";

// Bounded TTL caches, keyed per-resource. All in-process/in-memory — this is
// a single always-on instance, not a distributed deployment, so no shared
// cache store (Redis etc.) is needed. Caps exist so a long-uptime process
// doesn't grow its Map unboundedly; eviction is oldest-inserted-first, which
// is good enough here since entries also expire on their own via TTL.
function makeCache(maxEntries) {
	const store = new Map();
	return {
		get(key) {
			const hit = store.get(key);
			if (!hit) return undefined;
			if (Date.now() > hit.expires) {
				store.delete(key);
				return undefined;
			}
			return hit.value;
		},
		set(key, value, ttlMs) {
			if (store.size >= maxEntries) {
				const oldestKey = store.keys().next().value;
				store.delete(oldestKey);
			}
			store.set(key, { value, expires: Date.now() + ttlMs });
		},
	};
}

// OSM basemap tiles for a given z/x/y essentially never change on the
// timescale this process stays up, so these are cached long.
const OSM_TILE_TTL_MS = 24 * 60 * 60 * 1000;
const osmTileCache = makeCache(2000);

// RainViewer tiles are per-frame-timestamp, so the cache key already
// encodes "which frame" — safe to cache for longer than the ~10 min radar
// refresh cadence since a given frame's own tiles never change once issued.
const RADAR_TILE_TTL_MS = 30 * 60 * 1000;
const radarTileCache = makeCache(4000);

// weather-maps.json (the frame list) changes roughly every 10 min.
const RADAR_META_TTL_MS = 2 * 60 * 1000;
const radarMetaCache = makeCache(1);

const FETCH_TIMEOUT_MS = 8000;

async function geocodePlace(name) {
	const geoUrl = new URL("https://geocoding-api.open-meteo.com/v1/search");
	geoUrl.searchParams.set("name", name);
	geoUrl.searchParams.set("count", "1");
	const res = await fetch(geoUrl.toString(), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	if (!res.ok) return null;
	const data = await res.json();
	const hit = (data.results || [])[0];
	if (!hit) return null;
	return {
		name: hit.name,
		country: hit.country,
		lat: hit.latitude,
		lon: hit.longitude,
	};
}

function lonToTileX(lon, z) {
	return ((lon + 180) / 360) * Math.pow(2, z);
}

function latToTileY(lat, z) {
	const rad = (lat * Math.PI) / 180;
	return (
		((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) *
		Math.pow(2, z)
	);
}

function centerGrid(lat, lon) {
	const xf = lonToTileX(lon, ZOOM);
	const yf = latToTileY(lat, ZOOM);
	const margin = Math.floor(GRID / 2);
	const x0 = Math.floor(xf) - margin;
	const y0 = Math.floor(yf) - margin;
	const pointPxX = (xf - x0) * TILE_SIZE;
	const pointPxY = (yf - y0) * TILE_SIZE;
	const canvasSize = GRID * TILE_SIZE;
	const clamp = (v) => Math.max(0, Math.min(canvasSize - OUTPUT_SIZE, v));
	return {
		x0,
		y0,
		cropLeft: clamp(Math.round(pointPxX - OUTPUT_SIZE / 2)),
		cropTop: clamp(Math.round(pointPxY - OUTPUT_SIZE / 2)),
	};
}

async function fetchBuffer(url, headers) {
	const res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	if (!res.ok) {
		throw new Error(`fetch failed ${res.status} for ${url}`);
	}
	return Buffer.from(await res.arrayBuffer());
}

async function fetchBufferCached(cache, key, url, headers, ttlMs) {
	const hit = cache.get(key);
	if (hit) return hit;
	const buf = await fetchBuffer(url, headers);
	cache.set(key, buf, ttlMs);
	return buf;
}

async function radarMeta() {
	const cached = radarMetaCache.get("meta");
	if (cached) return cached;

	const res = await fetch("https://api.rainviewer.com/public/weather-maps.json", {
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`weather-maps.json fetch failed ${res.status}`);
	const meta = await res.json();
	const frames = meta.radar && meta.radar.past;
	if (!frames || !frames.length) {
		throw new Error("no radar frames in weather-maps.json");
	}
	const result = { host: meta.host, frames }; // frames sorted oldest -> newest
	radarMetaCache.set("meta", result, RADAR_META_TTL_MS);
	return result;
}

function osmTileUrl(z, x, y) {
	return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
}

function rainviewerTileUrl(host, path, z, x, y) {
	// color=2 (Universal Blue), smooth=1, snow=1 — matches rainviewer.com's
	// own default site rendering.
	return `${host}${path}/${TILE_SIZE}/${z}/${x}/${y}/2/1_1.png`;
}

function gridOffsets(x0, y0) {
	const offsets = [];
	for (let row = 0; row < GRID; row++) {
		for (let col = 0; col < GRID; col++) {
			offsets.push({ x: x0 + col, y: y0 + row, left: col * TILE_SIZE, top: row * TILE_SIZE });
		}
	}
	return offsets;
}

async function fetchBasemapTiles(offsets) {
	return Promise.all(
		offsets.map((o) =>
			fetchBufferCached(
				osmTileCache,
				`${ZOOM}/${o.x}/${o.y}`,
				osmTileUrl(ZOOM, o.x, o.y),
				{ "User-Agent": OSM_USER_AGENT },
				OSM_TILE_TTL_MS
			)
		)
	);
}

async function compositeFrame(offsets, basemapTiles, radarHost, radarPath, cropLeft, cropTop) {
	const overlays = await Promise.all(
		offsets.map((o) =>
			fetchBufferCached(
				radarTileCache,
				`${radarPath}/${ZOOM}/${o.x}/${o.y}`,
				rainviewerTileUrl(radarHost, radarPath, ZOOM, o.x, o.y),
				undefined,
				RADAR_TILE_TTL_MS
			)
		)
	);
	const tiles = await Promise.all(
		basemapTiles.map((base, i) => sharp(base).composite([{ input: overlays[i] }]).png().toBuffer())
	);
	const canvasSize = GRID * TILE_SIZE;
	// Two separate sharp() pipelines, not .composite().extract() chained in
	// one — see radar.md, confirmed sharp 0.33.5 quirk where chaining them
	// silently ignores the extract offset.
	const composed = await sharp({
		create: {
			width: canvasSize,
			height: canvasSize,
			channels: 4,
			background: { r: 0, g: 0, b: 0, alpha: 1 },
		},
	})
		.composite(tiles.map((buf, i) => ({ input: buf, left: offsets[i].left, top: offsets[i].top })))
		.png()
		.toBuffer();

	return sharp(composed)
		.extract({ left: cropLeft, top: cropTop, width: OUTPUT_SIZE, height: OUTPUT_SIZE })
		.png()
		.toBuffer();
}

async function buildCompositeImage(lat, lon) {
	const { host, frames } = await radarMeta();
	const { x0, y0, cropLeft, cropTop } = centerGrid(lat, lon);
	const offsets = gridOffsets(x0, y0);
	const basemapTiles = await fetchBasemapTiles(offsets);
	return compositeFrame(offsets, basemapTiles, host, frames[frames.length - 1].path, cropLeft, cropTop);
}

async function buildAnimatedGif(lat, lon) {
	const { host, frames } = await radarMeta();
	const { x0, y0, cropLeft, cropTop } = centerGrid(lat, lon);
	const offsets = gridOffsets(x0, y0);
	const basemapTiles = await fetchBasemapTiles(offsets);

	// Sequential, not Promise.all across frames — keeps concurrent load
	// against RainViewer's tile server reasonable for a real (if small)
	// audience, not just a manual test run.
	const gif = GIFEncoder();
	for (const frame of frames) {
		const pngBuf = await compositeFrame(offsets, basemapTiles, host, frame.path, cropLeft, cropTop);
		const { data, info } = await sharp(pngBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
		const palette = quantize(data, 256);
		const index = applyPalette(data, palette);
		gif.writeFrame(index, info.width, info.height, { palette, delay: 300 });
	}
	gif.finish();
	return Buffer.from(gif.bytes());
}

function parseLatLon(url) {
	const lat = parseFloat(url.searchParams.get("lat"));
	const lon = parseFloat(url.searchParams.get("lon"));
	if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
	return { lat, lon };
}

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, `http://${req.headers.host}`);

	if (url.pathname === "/health") {
		res.writeHead(200, { "Content-Type": "text/plain" });
		res.end("ok");
		return;
	}

	if (url.pathname === "/geocode") {
		const place = url.searchParams.get("place") || "";
		try {
			const hit = await geocodePlace(place);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify(hit || { error: "not found" }));
		} catch (err) {
			console.error(err);
			res.writeHead(500, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: err.message }));
		}
		return;
	}

	if (url.pathname === "/map.png") {
		const latLon = parseLatLon(url);
		if (!latLon) {
			res.writeHead(400, { "Content-Type": "text/plain" });
			res.end("lat/lon required");
			return;
		}
		try {
			const png = await buildCompositeImage(latLon.lat, latLon.lon);
			// A minute of edge/client caching is enough to absorb the
			// static-then-play double-load of the same location without
			// serving stale radar for long.
			res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=60" });
			res.end(png);
		} catch (err) {
			console.error(err);
			res.writeHead(502, { "Content-Type": "text/plain" });
			res.end("Failed to build composite: " + err.message);
		}
		return;
	}

	if (url.pathname === "/map.gif") {
		const latLon = parseLatLon(url);
		if (!latLon) {
			res.writeHead(400, { "Content-Type": "text/plain" });
			res.end("lat/lon required");
			return;
		}
		try {
			const gif = await buildAnimatedGif(latLon.lat, latLon.lon);
			res.writeHead(200, { "Content-Type": "image/gif", "Cache-Control": "public, max-age=60" });
			res.end(gif);
		} catch (err) {
			console.error(err);
			res.writeHead(502, { "Content-Type": "text/plain" });
			res.end("Failed to build animated gif: " + err.message);
		}
		return;
	}

	if (url.pathname === "/") {
		res.writeHead(200, { "Content-Type": "text/html" });
		res.end(
			`<!doctype html><html><body style="margin:0;background:#111;color:#fff;font-family:sans-serif">
				<p>static (Rome, default):</p>
				<img src="/map.png?lat=42.8&lon=12.5" style="display:block;width:512px;height:512px;image-rendering:pixelated">
				<p>animated (Rome, default):</p>
				<img src="/map.gif?lat=42.8&lon=12.5" style="display:block;width:512px;height:512px;image-rendering:pixelated">
				<p>try e.g. <a href="/geocode?place=Tokyo" style="color:#8cf">/geocode?place=Tokyo</a></p>
			</body></html>`
		);
		return;
	}

	res.writeHead(404);
	res.end("not found");
});

server.listen(PORT, "0.0.0.0", () => {
	console.log(`radar-server listening on http://0.0.0.0:${PORT}`);
	console.log(`Health check: http://localhost:${PORT}/health`);
	console.log(`Browser preview: http://localhost:${PORT}/`);
});
