# INSTALL.md

## 1) Prerequisites

- Linux/macOS/WSL (Windows via WSL recommended)
- Node.js 18+ (Node 20+ recommended)
- `curl` available in PATH
- OpenClaw installed and running

Optional but useful:
- `jq` for JSON inspection

## 2) Install CLI scripts

From this repo directory:

```bash
npm install
chmod +x translink.js translink_route_eta.js translink_eta.js
```

### Option A (simple): run with `node`

```bash
node translink.js translink_schedule_routes --per-page 3
```

### Option B (recommended): install wrappers in `~/bin`

```bash
mkdir -p ~/bin
ln -sf "$(pwd)/translink.js" ~/bin/translink
ln -sf "$(pwd)/translink_route_eta.js" ~/bin/translink_route_eta
ln -sf "$(pwd)/translink_eta.js" ~/bin/translink_eta
```

If needed, add `~/bin` to PATH (bash):

```bash
echo 'export PATH="$HOME/bin:$PATH"' >> ~/.bashrc
source ~/.bashrc
```

## 3) OpenClaw: expose as native commands/plugin

There are two common patterns:

---

### Pattern A — CLI-only (quickest)

Use from shell or agent `exec` directly:

```bash
translink_schedule_routes --per-page 5
```

(If you use wrappers, map/alias command names as desired.)

---

### Pattern B — Full OpenClaw plugin + skill (recommended)

1. Place plugin extension folder (example):

```text
~/.openclaw/workspace/extensions/translink-cli
```

2. Update `~/.openclaw/openclaw.json`:

```json5
{
  "plugins": {
    "load": {
      "paths": [
        "~/.openclaw/workspace/extensions/translink-cli"
      ]
    },
    "entries": {
      "translink-cli": {
        "enabled": true,
        "config": {
          "binDir": "~/bin",
          "timeoutMs": 120000
        }
      }
    },
    "allow": [
      "translink-cli"
    ]
  }
}
```

3. Restart gateway:

```bash
openclaw gateway restart
```

4. Verify plugin loaded:

```bash
openclaw plugins list
```

## 4) Verify functionality

### Static GTFS

```bash
node translink.js translink_schedule_routes --per-page 3
node translink.js translink_schedule_stops --where stop_id=010824 --fields stop_id,stop_name
```

### Realtime GTFS-RT

```bash
node translink.js translink_tripupdates --per-page 3 --time iso
node translink.js translink_vehiclepositions --per-page 3 --time iso
```

### ETA helper

```bash
TL_STOP_ID=010824 TL_ROUTE_SHORT=M1 node translink_route_eta.js --text
```

## 5) Skill usage

If also installing the Translink skill in OpenClaw:

- skill should describe when to use `translink_*` command family
- include references for schema/relationships
- avoid user-specific defaults in skill docs

## 6) Troubleshooting

### `INVALID_FIELD` errors

Use the returned fuzzy suggestions and retry with corrected field names.

### No realtime rows

Realtime feed may be sparse/quiet at that moment. Retry with larger `--per-page`.

### Cache/schema issues

Force a refresh:

```bash
node translink.js translink_schedule_refresh
```

### Permission denied on scripts

```bash
chmod +x translink.js translink_route_eta.js translink_eta.js
```

## 7) Security & privacy notes

- Do not commit tokens/secrets in config files.
- Keep plugin allowlist explicit (`plugins.allow`).
- Review Translink data usage terms before redistribution/production use.
