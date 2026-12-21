# Progress

Legend: ✅ done · 🔄 in progress · ⏳ not started · ⛔ blocked (see NEEDS_FROM_ME.md)

| Milestone | Status | Notes |
| --- | --- | --- |
| M1 Scaffold, globe, fallback tiles, CI, tests | ✅ | Offline Natural Earth globe works with zero keys |
| M2 Backend, providers, caching, live aircraft | ✅ | Live adsb.lol data verified end-to-end through `wrangler dev`; airplanes.live ⛔ needs approval email |
| M3 Motion, models, cameras, info panel, search | ✅ | Chase / orbit / cockpit verified in headless Chromium (tablet + phone); adsbdb enrichment live |
| M4 Airports, phase detection, takeoff/landing, Google tiles | ✅ | Tower/runway cams verified on the scripted DEL 28 arrival. Google tiles path coded but ⛔ untested without a key |
| M5 Weather/sky, quality, performance | ✅ | Haze fog verified with live Delhi METAR (1.1 km HZ); clouds at METAR base; settings sheet |
| M6 Track storage, replay, alerts | ✅ | D1 track write/read + cron verified under `wrangler dev`; push crypto verified vs RFC 8291 |
| M7 Auth, feature flags, paywall (off), Razorpay test, analytics | ✅ | Paywall flow verified end-to-end in mock mode; JWT + Razorpay signatures/webhooks unit-tested |
| M8 PWA polish, legal, deploy, README | ✅ | Installable + offline shell verified by e2e; legal pages; deploy scripts + manual workflow; README |
| Real airports without a key | ✅ | Esri satellite layer + OSM 3D terminals/towers/jet bridges; tower cam in the real tower (D-028) |
| Best 3D without keys | ✅ | Worldwide 3D terrain with flattened airports; architectural airport meshes with lit windows; full airfield lighting incl. PAPI; night Earth with city lights; airline paint schemes; aircraft strobes/beacons/landing lights; 256 airports pre-built (D-032) |
| 3D airports, 2D city | ✅ | Google 3D tiles clipped to airport outlines, flat 2D satellite map elsewhere (default; "Everywhere" in Settings). Verified with a stand-in tileset (no Google key yet) (D-031) |
| Runway assignment + India-first rollout | ✅ | Runway in use learned live (lined up → traffic → wind → geometry), shown in the info panel and used by runway/tower cams; Indian international airports' 3D scenery shipped; airline-specific replica slots (D-030, docs/india-rollout.md) |
| Per-type aircraft models | ✅ | 53 generated models / 218 ICAO types, airline tail colours, gear retracts in flight; import script for licensed photoreal models (D-029) |
| Downloaded airframes | ✅ | A320, A320neo, A321/A321neo, 737-800, 737 MAX 8, 787-9, A380, ATR 72, Q400, CRJ200 use CC-BY Sketchfab models; the import tool detects orientation, paint zones and landing gear from the shape, so they take airline colours and retract gear (787 and A380 borrow generated gear). Other types stay generated (D-033) |

## Test status (last run)
- `npm run typecheck` — clean (web, worker, scripts).
- `npm test` — 47 files / 240 tests passing.
- `npm run test:e2e` — 20 tests (10 flows × tablet + phone) passing against the mock-mode production build. Without a GPU
  the freemium flow can need more than the default 90 s: add `--timeout=300000`.

## Not yet verified (needs keys, accounts or a real device)
- ⛔ Google Photorealistic 3D Tiles rendering, session caps against real Google billing, tile preloading, curated
  tower/runway camera positions over real photogrammetry (NEEDS_FROM_ME §3).
- ⛔ Cesium ion terrain/imagery layer (§4) and OpenSky provider against the real API (§10; unit-tested with fakes).
- ⛔ Real Web Push delivery to a phone (§6), Supabase sign-in (§7), Razorpay test checkout + webhooks (§8).
- ⛔ GPU frame rate on a mid-range Android device (CPU side measured: ~0.12 ms/frame for 200 aircraft).
- airplanes.live returns 403 until access is granted (§2).

## Known limitations / next steps
- Community ADS-B coverage over India is sparse (D-008); a licensed feed is the real fix (§12).
- The main JS chunk is ~4.2 MB (CesiumJS); fine for a cached PWA, but a lazy-loaded split would speed up first load.
- Clouds are volumetric, but their shapes are random: kind, height and cover follow the weather report of the nearest
  airport, not the exact clouds in the sky. They are drawn within about 150 km of it (D-035).
- Browsers without graphics acceleration (hardware acceleration off) only reach 1 to 3 frames a second (D-037).
- No CSP header yet (D-027).
