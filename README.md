# Translink CLI + OpenClaw Skill (Public)

Public, generic tooling for querying Translink South East Queensland GTFS static + GTFS-Realtime feeds from command line and OpenClaw.

This repo is designed to be reusable by other OpenClaw users.

## What this includes

- `translink.js` — core CLI engine (static + realtime commands)
- `translink_route_eta.js` — generic route/stop ETA helper
- `translink_eta.js` — short alias to `translink_route_eta.js`
- `package.json` — Node package metadata/dependency (`gtfs-realtime-bindings`)

> This package intentionally contains no personal stop IDs, route assumptions, tokens, or environment-specific paths.

## Features

- Static GTFS queries (`agency`, `routes`, `trips`, `stops`, `stop_times`, etc.)
- Realtime GTFS-RT queries (`TripUpdates`, `VehiclePositions`, `Alerts`)
- Shared filtering/pagination contract across commands
- Schema snapshot + drift reporting
- Generic ETA helper via environment variables

## Example commands

### Static schedule

```bash
node translink.js translink_schedule_routes --per-page 5
node translink.js translink_schedule_stops --where stop_id=010824 --fields stop_id,stop_name
```

### Realtime

```bash
node translink.js translink_tripupdates --per-page 5 --time iso
node translink.js translink_vehiclepositions --per-page 5 --time iso
```

### ETA helper (generic)

```bash
TL_STOP_ID=010824 TL_ROUTE_SHORT=M1 node translink_route_eta.js --text
```

## OpenClaw integration summary

Use this CLI together with the Translink skill/plugin in OpenClaw to expose:

- shell commands: `translink_*`
- plugin slash commands: `/translink_*`

See `INSTALL.md` for full setup.

## Data source

- Static GTFS ZIP: `https://gtfsrt.api.translink.com.au/gtfs/SEQ_SCH_GTFS.zip`
- Realtime GTFS-RT endpoints under: `https://gtfsrt.api.translink.com.au/api/realtime/SEQ/`

Check Translink terms/licensing before production/commercial use.

## License

Add your preferred open-source license (MIT/Apache-2.0/etc.) before publishing.
