#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const GtfsRealtimeBindings = require('gtfs-realtime-bindings');

const HOME = process.env.HOME || require('os').homedir();
const BASE = path.join(HOME, '.openclaw', 'cache', 'translink', 'current');
const STOP_ID = process.env.TL_STOP_ID || '010824';
const ROUTE_SHORT = process.env.TL_ROUTE_SHORT || 'M1';
const VEHICLE_POS_URL = 'https://gtfsrt.api.translink.com.au/api/realtime/SEQ/VehiclePositions';
const TRIP_UPDATES_URL = 'https://gtfsrt.api.translink.com.au/api/realtime/SEQ/TripUpdates';
const SCHOOL_CALENDAR_PATH =
  process.env.TL_SCHOOL_CALENDAR || path.join(HOME, '.openclaw', 'cache', 'translink', 'school-calendar.json');

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else inQ = !inQ;
    } else if (ch === ',' && !inQ) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

function readCsv(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const header = parseCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const values = parseCsvLine(lines[i]);
    const row = {};
    header.forEach((h, idx) => (row[h] = values[idx] ?? ''));
    rows.push(row);
  }
  return rows;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function fmtMins(seconds) {
  if (!Number.isFinite(seconds)) return 'unknown';
  if (seconds <= 0) return 'due';
  return `${Math.round(seconds / 60)} min`;
}

function loadSchoolCalendar() {
  try {
    return JSON.parse(fs.readFileSync(SCHOOL_CALENDAR_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function brisbaneDateInfo() {
  const override = (process.env.TL_DATE || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(override)) {
    const d = new Date(`${override}T00:00:00+10:00`);
    const wd = new Intl.DateTimeFormat('en-AU', { weekday: 'short', timeZone: 'Australia/Brisbane' }).format(d);
    return { date: override, weekday: wd, weekend: wd === 'Sat' || wd === 'Sun', override: true };
  }

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Australia/Brisbane',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(new Date());

  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }

  const date = `${map.year}-${map.month}-${map.day}`;
  const weekday = map.weekday; // Mon/Tue/Wed/Thu/Fri/Sat/Sun
  const weekend = weekday === 'Sat' || weekday === 'Sun';
  return { date, weekday, weekend, override: false };
}

function inDateRange(date, start, end) {
  return date >= start && date <= end;
}

function schoolDayStatus(calendar, dateInfo) {
  if (dateInfo.weekend) {
    return { school_day: false, reason: 'weekend', label: dateInfo.weekday };
  }

  if (!calendar) {
    return { school_day: true, reason: 'calendar_missing', label: 'calendar missing; proceeding' };
  }

  const exclusion = (calendar.exclusions || []).find((x) => x.date === dateInfo.date);
  if (exclusion) {
    return {
      school_day: false,
      reason: exclusion.type || 'excluded',
      label: exclusion.label || 'excluded date',
    };
  }

  const term = (calendar.term_ranges || []).find((t) => inDateRange(dateInfo.date, t.start, t.end));
  if (!term) {
    return { school_day: false, reason: 'outside_term', label: 'outside school term range' };
  }

  return { school_day: true, reason: 'in_term', label: term.label || 'term day' };
}

async function fetchFeed(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(buf);
}

async function main() {
  const textMode = process.argv.includes('--text');
  const force = process.argv.includes('--force');

  const dateInfo = brisbaneDateInfo();
  const calendar = loadSchoolCalendar();
  const dayStatus = schoolDayStatus(calendar, dateInfo);

  if (!force && !dayStatus.school_day) {
    const payload = {
      ok: true,
      skipped: true,
      route_short_name: ROUTE_SHORT,
      stop_id: STOP_ID,
      checked_date: dateInfo.date,
      checked_weekday: dateInfo.weekday,
      school_day: false,
      reason: dayStatus.reason,
      detail: dayStatus.label,
    };
    if (textMode) {
      console.log(
        `Route ${ROUTE_SHORT}: skipped on ${dateInfo.date} (${dateInfo.weekday}) — ${dayStatus.label}.`
      );
    } else {
      console.log(JSON.stringify(payload, null, 2));
    }
    return;
  }

  const stops = readCsv(path.join(BASE, 'stops.txt'));
  const routes = readCsv(path.join(BASE, 'routes.txt'));
  const trips = readCsv(path.join(BASE, 'trips.txt'));

  const stop = stops.find((s) => (s.stop_id || '').trim() === STOP_ID);
  if (!stop) throw new Error(`Stop ${STOP_ID} not found in stops.txt`);
  const stopLat = n(String(stop.stop_lat || '').trim());
  const stopLon = n(String(stop.stop_lon || '').trim());
  if (stopLat == null || stopLon == null) throw new Error(`Stop ${STOP_ID} has invalid coordinates`);

  const routeIds = new Set(
    routes
      .filter((r) => String(r.route_short_name || '').trim() === ROUTE_SHORT)
      .map((r) => String(r.route_id || '').trim())
      .filter(Boolean)
  );
  if (!routeIds.size) throw new Error(`No route_id found for route_short_name=${ROUTE_SHORT}`);

  const tripToRoute = new Map();
  for (const t of trips) {
    const rid = String(t.route_id || '').trim();
    if (!routeIds.has(rid)) continue;
    tripToRoute.set(String(t.trip_id || '').trim(), rid);
  }

  const [vpFeed, tuFeed] = await Promise.all([fetchFeed(VEHICLE_POS_URL), fetchFeed(TRIP_UPDATES_URL)]);

  const nowSec = Math.floor(Date.now() / 1000);

  const tripUpdateByTrip = new Map();
  for (const e of tuFeed.entity || []) {
    const tu = e.tripUpdate;
    const tid = String(tu?.trip?.tripId || '');
    if (!tid) continue;
    tripUpdateByTrip.set(tid, tu);
  }

  const candidates = [];
  for (const e of vpFeed.entity || []) {
    const v = e.vehicle;
    const tripId = String(v?.trip?.tripId || '');
    const routeId = String(v?.trip?.routeId || '');
    if (!tripId || !routeId || !routeIds.has(routeId)) continue;

    const lat = n(v?.position?.latitude);
    const lon = n(v?.position?.longitude);
    if (lat == null || lon == null) continue;

    const distM = haversineMeters(lat, lon, stopLat, stopLon);
    const speed = n(v?.position?.speed);

    let etaSec = null;
    let etaMethod = 'unknown';

    const tu = tripUpdateByTrip.get(tripId);
    if (tu?.stopTimeUpdate?.length) {
      const stu = tu.stopTimeUpdate.find((x) => String(x.stopId || '') === STOP_ID);
      const etaEpoch = Number(stu?.arrival?.time || stu?.departure?.time || 0);
      if (etaEpoch > 0) {
        etaSec = etaEpoch - nowSec;
        etaMethod = 'trip_update';
      }
    }

    if (etaSec == null && speed != null && speed > 0.2) {
      etaSec = distM / speed;
      etaMethod = 'speed_estimate';
    }

    candidates.push({
      vehicle_id: String(v?.vehicle?.id || ''),
      vehicle_label: String(v?.vehicle?.label || ''),
      trip_id: tripId,
      route_id: routeId,
      timestamp: Number(v?.timestamp || 0),
      latitude: lat,
      longitude: lon,
      speed_mps: speed,
      distance_m: Math.round(distM),
      eta_seconds: etaSec != null ? Math.round(etaSec) : null,
      eta_method: etaMethod,
    });
  }

  const ranked = candidates.slice().sort((a, b) => {
    const aEta = a.eta_seconds == null ? Number.POSITIVE_INFINITY : Math.max(a.eta_seconds, 0);
    const bEta = b.eta_seconds == null ? Number.POSITIVE_INFINITY : Math.max(b.eta_seconds, 0);
    if (aEta !== bEta) return aEta - bEta;
    return a.distance_m - b.distance_m;
  });

  const best = ranked[0] || null;

  const payload = {
    ok: true,
    checked_at: new Date().toISOString(),
    checked_date: dateInfo.date,
    checked_weekday: dateInfo.weekday,
    school_day: true,
    school_day_detail: dayStatus.label,
    route_short_name: ROUTE_SHORT,
    stop: {
      stop_id: STOP_ID,
      stop_name: String(stop.stop_name || '').trim(),
      lat: stopLat,
      lon: stopLon,
    },
    active_vehicles: ranked.length,
    best_vehicle: best,
    top3: ranked.slice(0, 3),
  };

  if (!textMode) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  if (!best) {
    console.log(`Route ${ROUTE_SHORT}: no active vehicle currently detected for stop ${STOP_ID} (${payload.stop.stop_name}).`);
    return;
  }

  const km = (best.distance_m / 1000).toFixed(2);
  const etaText = fmtMins(best.eta_seconds);
  const via = best.eta_method === 'trip_update' ? 'trip update' : best.eta_method === 'speed_estimate' ? 'speed estimate' : 'unknown';
  const label = best.vehicle_label || best.vehicle_id || 'unknown vehicle';

  console.log(
    `Route ${ROUTE_SHORT} @ ${new Date().toLocaleTimeString('en-AU', { hour12: false, timeZone: 'Australia/Brisbane' })}: ` +
      `${label} is ${km} km from stop ${STOP_ID} (${payload.stop.stop_name}), ETA ${etaText} (${via}).`
  );
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err.message || String(err) }, null, 2));
  process.exit(2);
});
