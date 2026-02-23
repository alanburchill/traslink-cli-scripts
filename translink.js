#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const readline = require('readline');
const GtfsRealtimeBindings = require('gtfs-realtime-bindings');

const HOME = process.env.HOME || require('os').homedir();
const WORKSPACE_DIR = process.env.OPENCLAW_WORKSPACE || path.join(HOME, '.openclaw', 'workspace');
const CACHE_DIR = path.join(HOME, '.openclaw', 'cache', 'translink');
const ZIP_URL = 'https://gtfsrt.api.translink.com.au/gtfs/SEQ_SCH_GTFS.zip';
const ZIP_PATH = path.join(CACHE_DIR, 'SEQ_SCH_GTFS.zip');
const CURRENT_DIR = path.join(CACHE_DIR, 'current');
const SCHEMA_SNAPSHOT = path.join(CACHE_DIR, 'schema-latest.json');
const SCHEMA_HISTORY = path.join(CACHE_DIR, 'schema-history.jsonl');
const REFRESH_LOCK = path.join(CACHE_DIR, '.refresh.lock');
const GENERATED_SCHEMA_DOC = path.join(CACHE_DIR, 'schema-generated.md');

const SKILL_DOC_TARGETS = [
  path.join(WORKSPACE_DIR, 'skills', 'translink-cli', 'references', 'schema-generated.md'),
  path.join(WORKSPACE_DIR, 'extensions', 'translink-cli', 'skills', 'translink-cli', 'references', 'schema-generated.md')
];

const DEFAULT_PER_PAGE = 20;
const MAX_PER_PAGE = 200;
const TTL_MS = 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 30 * 60 * 1000;
const LOCK_WAIT_MS = 120 * 1000;
const SCHEMA_SAMPLE_ROWS = 5000;

const STATIC_FILES = new Set([
  'agency', 'calendar', 'calendar_dates', 'feed_info', 'routes', 'shapes', 'stops', 'stop_times', 'trips'
]);

const REALTIME = {
  translink_tripupdates: 'https://gtfsrt.api.translink.com.au/api/realtime/SEQ/TripUpdates',
  translink_vehiclepositions: 'https://gtfsrt.api.translink.com.au/api/realtime/SEQ/VehiclePositions',
  translink_alerts: 'https://gtfsrt.api.translink.com.au/api/realtime/SEQ/Alerts'
};

const FIELD_PURPOSE = {
  agency: {
    agency_id: 'Agency identifier (joined by routes.agency_id).',
    agency_name: 'Public agency name.',
    agency_url: 'Agency website URL.',
    agency_timezone: 'Agency timezone (IANA).',
    agency_lang: 'Default language code.',
    agency_phone: 'Agency contact phone.'
  },
  calendar: {
    service_id: 'Service pattern identifier (joined by trips.service_id).',
    monday: 'Service runs Monday (0/1).', tuesday: 'Service runs Tuesday (0/1).', wednesday: 'Service runs Wednesday (0/1).',
    thursday: 'Service runs Thursday (0/1).', friday: 'Service runs Friday (0/1).', saturday: 'Service runs Saturday (0/1).', sunday: 'Service runs Sunday (0/1).',
    start_date: 'Service start date (YYYYMMDD).',
    end_date: 'Service end date (YYYYMMDD).'
  },
  calendar_dates: {
    service_id: 'Service identifier.',
    date: 'Exception date (YYYYMMDD).',
    exception_type: '1=added service, 2=removed service.'
  },
  feed_info: {
    feed_publisher_name: 'Feed publisher name.',
    feed_publisher_url: 'Feed publisher URL.',
    feed_lang: 'Feed default language code.',
    feed_start_date: 'Feed coverage start date (YYYYMMDD).',
    feed_end_date: 'Feed coverage end date (YYYYMMDD).'
  },
  routes: {
    route_id: 'Route identifier (joined by trips.route_id).',
    agency_id: 'Agency identifier (agency.agency_id).',
    route_short_name: 'Public route short name.',
    route_long_name: 'Public route long name.',
    route_desc: 'Route description text.',
    route_type: 'GTFS route type enum.',
    route_url: 'Route URL.',
    route_color: 'Hex route color (without #).',
    route_text_color: 'Hex text color (without #).'
  },
  shapes: {
    shape_id: 'Shape identifier (joined by trips.shape_id).',
    shape_pt_lat: 'Shape point latitude.',
    shape_pt_lon: 'Shape point longitude.',
    shape_pt_sequence: 'Shape point order within shape_id.'
  },
  stops: {
    stop_id: 'Stop identifier (joined by stop_times.stop_id).',
    stop_code: 'Public stop code.',
    stop_name: 'Stop public name.',
    stop_desc: 'Stop description.',
    stop_lat: 'Stop latitude.',
    stop_lon: 'Stop longitude.',
    zone_id: 'Fare zone identifier.',
    stop_url: 'Stop URL.',
    location_type: 'Stop/station type enum.',
    parent_station: 'Parent station stop_id (self join).',
    platform_code: 'Platform code/name.'
  },
  stop_times: {
    trip_id: 'Trip identifier (trips.trip_id).',
    arrival_time: 'Arrival time HH:MM:SS.',
    departure_time: 'Departure time HH:MM:SS.',
    stop_id: 'Stop identifier (stops.stop_id).',
    stop_sequence: 'Order within trip.',
    pickup_type: 'Pickup behavior enum.',
    drop_off_type: 'Drop-off behavior enum.',
    timepoint: 'Timepoint indicator enum.'
  },
  trips: {
    route_id: 'Route identifier (routes.route_id).',
    service_id: 'Service identifier (calendar.service_id).',
    trip_id: 'Trip identifier (joined by stop_times.trip_id).',
    trip_headsign: 'Trip destination/sign text.',
    direction_id: 'Direction enum.',
    block_id: 'Block identifier.',
    shape_id: 'Shape identifier (shapes.shape_id).'
  }
};

const PK_FK = {
  agency: { pk: ['agency_id'], fk: [] },
  calendar: { pk: ['service_id'], fk: [] },
  calendar_dates: { pk: ['service_id', 'date'], fk: ['service_id -> calendar.service_id'] },
  feed_info: { pk: [], fk: [] },
  routes: { pk: ['route_id'], fk: ['agency_id -> agency.agency_id'] },
  shapes: { pk: ['shape_id', 'shape_pt_sequence'], fk: [] },
  stops: { pk: ['stop_id'], fk: ['parent_station -> stops.stop_id'] },
  stop_times: { pk: ['trip_id', 'stop_sequence'], fk: ['trip_id -> trips.trip_id', 'stop_id -> stops.stop_id'] },
  trips: { pk: ['trip_id'], fk: ['route_id -> routes.route_id', 'service_id -> calendar.service_id', 'shape_id -> shapes.shape_id'] }
};

function nowIso() { return new Date().toISOString(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function fail(code, message, details = {}) {
  const payload = { error: { code, message, ...details } };
  console.error(JSON.stringify(payload, null, 2));
  process.exit(2);
}

function parseArgs(argv) {
  const args = {
    where: [], contains: [], inList: [],
    fields: null, sort: null, order: 'asc', page: 1, perPage: DEFAULT_PER_PAGE,
    format: 'table', countOnly: false, refresh: false, help: false, schema: false,
    raw: false, expand: false, time: 'epoch'
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail('MISSING_VALUE', `Missing value for ${a}`);
      i += 1;
      return argv[i];
    };

    if (a === '--where') args.where.push(next());
    else if (a === '--contains') args.contains.push(next());
    else if (a === '--in') args.inList.push(next());
    else if (a === '--fields') args.fields = next().split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--sort') args.sort = next();
    else if (a === '--order') args.order = (next() || '').toLowerCase();
    else if (a === '--page') args.page = Number(next());
    else if (a === '--per-page') args.perPage = Number(next());
    else if (a === '--format') args.format = (next() || '').toLowerCase();
    else if (a === '--time') args.time = (next() || '').toLowerCase();
    else if (a === '--count-only') args.countOnly = true;
    else if (a === '--refresh') args.refresh = true;
    else if (a === '--schema') args.schema = true;
    else if (a === '--raw') args.raw = true;
    else if (a === '--expand') args.expand = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else fail('UNKNOWN_ARGUMENT', `Unknown argument: ${a}`);
  }

  if (!['asc', 'desc'].includes(args.order)) fail('INVALID_ORDER', '--order must be asc|desc');
  if (!['table', 'json', 'csv'].includes(args.format)) fail('INVALID_FORMAT', '--format must be table|json|csv');
  if (!['epoch', 'iso'].includes(args.time)) fail('INVALID_TIME', '--time must be epoch|iso');
  if (!Number.isInteger(args.page) || args.page < 1) fail('INVALID_PAGE', '--page must be >= 1 integer');
  if (!Number.isInteger(args.perPage) || args.perPage < 1 || args.perPage > MAX_PER_PAGE) fail('INVALID_PER_PAGE', `--per-page must be 1..${MAX_PER_PAGE}`);

  return args;
}

function showHelp(cmd) {
  const shared = `\nShared parameters (all translink_* commands):\n  --where field=value      (repeatable, exact match)\n  --contains field=text    (repeatable, case-insensitive substring)\n  --in field=v1,v2         (repeatable)\n  --fields a,b,c\n  --sort field\n  --order asc|desc\n  --page N                 (default 1)\n  --per-page N             (default 20, max 200)\n  --format table|json|csv  (default table)\n  --count-only\n  --help\n`;
  const realtimeExtra = `\nRealtime extras:\n  --raw                   include raw GTFS-RT entity JSON\n  --expand                include expanded nested JSON fields\n  --time epoch|iso        timestamp rendering (default epoch)\n`;
  const scheduleExtra = `\nSchedule extras:\n  --refresh               force cache refresh before query\n  --schema                print current columns only\n`;

  const sections = [cmd, shared];
  if (cmd.startsWith('translink_schedule_')) sections.push(scheduleExtra);
  if (REALTIME[cmd]) sections.push(realtimeExtra);
  process.stdout.write(sections.join(''));
}

function isLockStale() {
  if (!fs.existsSync(REFRESH_LOCK)) return false;
  try {
    const age = Date.now() - fs.statSync(REFRESH_LOCK).mtimeMs;
    return age > LOCK_STALE_MS;
  } catch {
    return true;
  }
}

async function acquireRefreshLock(timeoutMs = LOCK_WAIT_MS) {
  const start = Date.now();
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  while (true) {
    try {
      const fd = fs.openSync(REFRESH_LOCK, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() }));
      fs.closeSync(fd);
      return () => {
        try { fs.unlinkSync(REFRESH_LOCK); } catch { /* ignore */ }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;

      if (isLockStale()) {
        try { fs.unlinkSync(REFRESH_LOCK); } catch { /* ignore */ }
        continue;
      }

      if (Date.now() - start > timeoutMs) {
        fail('LOCK_TIMEOUT', 'Timed out waiting for refresh lock', { lock: REFRESH_LOCK, timeout_ms: timeoutMs });
      }
      await sleep(250);
    }
  }
}

async function waitForRefreshIdle(timeoutMs = LOCK_WAIT_MS) {
  const start = Date.now();
  while (fs.existsSync(REFRESH_LOCK)) {
    if (isLockStale()) {
      try { fs.unlinkSync(REFRESH_LOCK); } catch { /* ignore */ }
      break;
    }
    if (Date.now() - start > timeoutMs) {
      fail('LOCK_TIMEOUT', 'Timed out waiting for refresh lock to clear', { lock: REFRESH_LOCK, timeout_ms: timeoutMs });
    }
    await sleep(200);
  }
}

async function ensureStaticCache(force = false) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const stale = !fs.existsSync(ZIP_PATH) || (Date.now() - fs.statSync(ZIP_PATH).mtimeMs) > TTL_MS;
  if (!force && !stale && fs.existsSync(CURRENT_DIR)) return;

  const release = await acquireRefreshLock();
  try {
    const staleAfterLock = !fs.existsSync(ZIP_PATH) || (Date.now() - fs.statSync(ZIP_PATH).mtimeMs) > TTL_MS;
    if (!force && !staleAfterLock && fs.existsSync(CURRENT_DIR)) return;

    const zipTmp = `${ZIP_PATH}.tmp.${process.pid}.${Date.now()}`;
    const dl = spawnSync('curl', ['-L', '--fail', '-o', zipTmp, ZIP_URL], { stdio: 'pipe', encoding: 'utf8' });
    if (dl.status !== 0) fail('DOWNLOAD_FAILED', 'Failed to download GTFS zip', { stderr: dl.stderr?.trim() });
    fs.renameSync(zipTmp, ZIP_PATH);

    const py = `
import zipfile, pathlib, shutil, time
cache = pathlib.Path(${JSON.stringify(CACHE_DIR)})
zip_path = pathlib.Path(${JSON.stringify(ZIP_PATH)})
current = pathlib.Path(${JSON.stringify(CURRENT_DIR)})
tmp = cache / f"current.tmp.{int(time.time())}"
backup = cache / f"current.prev.{int(time.time())}"
if tmp.exists(): shutil.rmtree(tmp)
tmp.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(zip_path) as z:
    z.extractall(tmp)
if current.exists():
    if backup.exists(): shutil.rmtree(backup)
    current.rename(backup)
tmp.rename(current)
if backup.exists(): shutil.rmtree(backup)
`;
    const ex = spawnSync('python3', ['-c', py], { stdio: 'pipe', encoding: 'utf8' });
    if (ex.status !== 0) fail('EXTRACT_FAILED', 'Failed to extract GTFS zip', { stderr: ex.stderr?.trim() });

    const { schema, drift } = await updateSchemaSnapshot();
    generateSchemaDocs(schema, drift);
  } finally {
    release();
  }
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === ',' && !inQ) {
      out.push(cur); cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

function readCsvHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(512 * 1024);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    const chunk = buf.subarray(0, bytes).toString('utf8').replace(/^\uFEFF/, '');
    const firstLine = chunk.split(/\r?\n/)[0] || '';
    return parseCsvLine(firstLine);
  } finally {
    fs.closeSync(fd);
  }
}

async function streamCsv(filePath, onRow) {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let fields = null;
  let rowIndex = 0;

  for await (const line of rl) {
    if (!line) continue;
    if (!fields) {
      fields = parseCsvLine(line.replace(/^\uFEFF/, ''));
      continue;
    }
    const values = parseCsvLine(line);
    const row = {};
    fields.forEach((f, idx) => row[f] = values[idx] ?? '');
    const keepGoing = await onRow(row, rowIndex++, fields);
    if (keepGoing === false) {
      rl.close();
      stream.destroy();
      break;
    }
  }
  return fields || [];
}

function inferValueKind(value) {
  if (value === '') return 'empty';
  if (/^\d{8}$/.test(value)) return 'date_yyyymmdd';
  if (/^\d{1,2}:\d{2}:\d{2}$/.test(value)) return 'time_hhmmss';
  if (/^(0|1)$/.test(value)) return 'bool01';
  if (/^-?\d+$/.test(value)) return 'integer';
  if (/^-?\d+\.\d+$/.test(value)) return 'float';
  if (/^https?:\/\//i.test(value)) return 'url';
  return 'text';
}

function inferColumnType(kinds) {
  const keys = [...kinds].filter(k => k !== 'empty');
  if (!keys.length) return { type: 'text', format: 'empty' };

  const set = new Set(keys);
  if (set.size === 1) {
    const only = keys[0];
    if (only === 'integer') return { type: 'integer', format: 'int' };
    if (only === 'float') return { type: 'float', format: 'float' };
    if (only === 'bool01') return { type: 'integer', format: '0|1' };
    if (only === 'date_yyyymmdd') return { type: 'string', format: 'YYYYMMDD' };
    if (only === 'time_hhmmss') return { type: 'string', format: 'HH:MM:SS' };
    if (only === 'url') return { type: 'string', format: 'url' };
  }

  if (set.has('float') && set.has('integer') && set.size === 2) return { type: 'float', format: 'float' };
  if (set.has('text') || set.has('url')) return { type: 'string', format: 'text' };
  return { type: 'string', format: 'mixed' };
}

async function inferCsvSchema(filePath, maxRows = SCHEMA_SAMPLE_ROWS) {
  const fields = readCsvHeader(filePath);
  const stats = Object.fromEntries(fields.map(f => [f, {
    non_empty: 0,
    empty: 0,
    kinds: new Set(),
    examples: []
  }]));

  let scanned = 0;
  await streamCsv(filePath, async (row) => {
    scanned += 1;
    for (const f of fields) {
      const value = String(row[f] ?? '');
      const kind = inferValueKind(value);
      stats[f].kinds.add(kind);
      if (kind === 'empty') stats[f].empty += 1;
      else {
        stats[f].non_empty += 1;
        if (stats[f].examples.length < 3 && !stats[f].examples.includes(value)) stats[f].examples.push(value);
      }
    }
    if (scanned >= maxRows) return false;
    return true;
  });

  const columns = fields.map((name) => {
    const st = stats[name];
    const inferred = inferColumnType(st.kinds);
    return {
      name,
      inferred_type: inferred.type,
      format: inferred.format,
      nullable: st.empty > 0,
      sampled_non_empty: st.non_empty,
      sampled_empty: st.empty,
      examples: st.examples
    };
  });

  return { columns, sample_rows: scanned };
}

function getColumnNames(fileSchema) {
  if (!fileSchema) return [];
  if (Array.isArray(fileSchema.columns)) {
    if (typeof fileSchema.columns[0] === 'string') return fileSchema.columns;
    return fileSchema.columns.map(c => c.name);
  }
  return [];
}

function getColumnTypeMap(fileSchema) {
  const out = {};
  if (!fileSchema || !Array.isArray(fileSchema.columns)) return out;
  for (const c of fileSchema.columns) {
    if (c && typeof c === 'object' && c.name) out[c.name] = c.inferred_type || 'string';
  }
  return out;
}

function computeSchemaVersion(filesObj) {
  const canonical = JSON.stringify(filesObj, Object.keys(filesObj).sort());
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

async function updateSchemaSnapshot() {
  const files = fs.readdirSync(CURRENT_DIR).filter(f => f.endsWith('.txt')).sort();
  const schema = {
    generated_at: nowIso(),
    sample_rows_per_file: SCHEMA_SAMPLE_ROWS,
    files: {},
    version: ''
  };

  const prev = fs.existsSync(SCHEMA_SNAPSHOT) ? JSON.parse(fs.readFileSync(SCHEMA_SNAPSHOT, 'utf8')) : null;

  for (const f of files) {
    const key = f.replace(/\.txt$/, '');
    const p = path.join(CURRENT_DIR, f);
    const fileSchema = await inferCsvSchema(p, SCHEMA_SAMPLE_ROWS);

    schema.files[f] = {
      key,
      columns: fileSchema.columns,
      sample_rows: fileSchema.sample_rows
    };
  }

  schema.version = computeSchemaVersion(schema.files);

  const drift = [];
  if (prev && prev.files) {
    for (const [file, nextSchema] of Object.entries(schema.files)) {
      const prevSchema = prev.files[file];
      const prevCols = new Set(getColumnNames(prevSchema));
      const nextCols = new Set(getColumnNames(nextSchema));

      const added = [...nextCols].filter(x => !prevCols.has(x));
      const removed = [...prevCols].filter(x => !nextCols.has(x));

      const prevTypes = getColumnTypeMap(prevSchema);
      const nextTypes = getColumnTypeMap(nextSchema);
      const type_changes = [];
      for (const col of [...nextCols].filter(c => prevCols.has(c))) {
        if (prevTypes[col] && nextTypes[col] && prevTypes[col] !== nextTypes[col]) {
          type_changes.push({ column: col, from: prevTypes[col], to: nextTypes[col] });
        }
      }

      if (added.length || removed.length || type_changes.length) {
        drift.push({
          file,
          added,
          removed,
          type_changes,
          breaking: removed.length > 0 || type_changes.length > 0
        });
      }
    }

    for (const oldFile of Object.keys(prev.files)) {
      if (!schema.files[oldFile]) {
        drift.push({ file: oldFile, added: [], removed: getColumnNames(prev.files[oldFile]), type_changes: [], breaking: true });
      }
    }
  }

  fs.writeFileSync(SCHEMA_SNAPSHOT, JSON.stringify(schema, null, 2));
  fs.appendFileSync(SCHEMA_HISTORY, JSON.stringify({ at: nowIso(), version: schema.version, drift, schema }) + '\n');

  return { schema, drift };
}


function generateSchemaDocs(schema, drift) {
  const lines = [];
  lines.push('# Translink Schema (Auto-generated)');
  lines.push('');
  lines.push(`Generated: ${schema.generated_at}`);
  lines.push(`Schema version: \`${schema.version}\``);
  lines.push('');

  if (drift.length) {
    lines.push('## Drift since previous snapshot');
    lines.push('');
    for (const d of drift) {
      lines.push(`- **${d.file}**${d.breaking ? ' (breaking)' : ''}`);
      if (d.added?.length) lines.push(`  - added: ${d.added.join(', ')}`);
      if (d.removed?.length) lines.push(`  - removed: ${d.removed.join(', ')}`);
      if (d.type_changes?.length) lines.push(`  - type_changes: ${d.type_changes.map(x => `${x.column}:${x.from}->${x.to}`).join(', ')}`);
    }
    lines.push('');
  } else {
    lines.push('## Drift since previous snapshot');
    lines.push('');
    lines.push('- No schema changes detected.');
    lines.push('');
  }

  lines.push('## PK/FK relationships');
  lines.push('');
  for (const [fileKey, rel] of Object.entries(PK_FK)) {
    lines.push(`- **${fileKey}.txt**`);
    lines.push(`  - PK: ${rel.pk.length ? rel.pk.join(', ') : '(none/metadata)'}`);
    lines.push(`  - FK: ${rel.fk.length ? rel.fk.join('; ') : '(none)'}`);
  }
  lines.push('');

  for (const [file, data] of Object.entries(schema.files)) {
    const fileKey = file.replace(/\.txt$/, '');
    lines.push(`## ${file}`);
    lines.push('');
    lines.push('| column | inferred_type | format | nullable | purpose | examples |');
    lines.push('|---|---|---|---|---|---|');
    for (const c of data.columns || []) {
      const purpose = FIELD_PURPOSE[fileKey]?.[c.name] || 'GTFS field (see spec).';
      const ex = (c.examples || []).join(' · ').replace(/\|/g, '\\|');
      lines.push(`| ${c.name} | ${c.inferred_type} | ${c.format} | ${c.nullable ? 'yes' : 'no'} | ${purpose.replace(/\|/g, '\\|')} | ${ex || '-'} |`);
    }
    lines.push('');
  }

  const content = lines.join('\n');
  fs.writeFileSync(GENERATED_SCHEMA_DOC, content);

  for (const target of SKILL_DOC_TARGETS) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    } catch {
      // Non-fatal: keep cache doc as source of truth.
    }
  }
}

function fuzzy(term, validFields) {
  const score = (a, b) => {
    if (!a || !b) return 0;
    a = a.toLowerCase(); b = b.toLowerCase();
    if (a === b) return 1;
    if (b.includes(a) || a.includes(b)) return 0.8;
    let common = 0;
    for (const ch of new Set(a)) if (b.includes(ch)) common++;
    return common / Math.max(a.length, b.length);
  };

  return validFields
    .map(v => ({ v, s: score(term, v) }))
    .filter(x => x.s >= 0.35)
    .sort((x, y) => y.s - x.s)
    .slice(0, 5)
    .map(x => x.v);
}

function validateFields(requested, validFields) {
  const invalid = requested.filter(f => !validFields.includes(f));
  if (!invalid.length) return;
  const suggestions = {};
  for (const bad of invalid) suggestions[bad] = fuzzy(bad, validFields);
  const firstBad = invalid[0];
  const firstFix = suggestions[firstBad]?.[0];
  const example = firstFix ? `Replace '${firstBad}' with '${firstFix}' in your query.` : undefined;

  fail('INVALID_FIELD', 'One or more fields are invalid', {
    invalid,
    suggestions,
    valid_fields: validFields,
    example
  });
}

function parseClauses(raw, label) {
  return raw.map(x => {
    const idx = x.indexOf('=');
    if (idx < 1) fail('INVALID_CLAUSE', `${label} expects field=value`, { input: x });
    return { field: x.slice(0, idx), value: x.slice(idx + 1) };
  });
}

function compileFilters(args) {
  return {
    where: parseClauses(args.where, '--where'),
    contains: parseClauses(args.contains, '--contains'),
    inList: parseClauses(args.inList, '--in').map(x => ({ field: x.field, values: x.value.split(',').map(v => v.trim()) }))
  };
}

function rowPassesFilters(row, compiled) {
  for (const w of compiled.where) if ((row[w.field] ?? '') !== w.value) return false;
  for (const c of compiled.contains) if (!String(row[c.field] ?? '').toLowerCase().includes(c.value.toLowerCase())) return false;
  for (const i of compiled.inList) if (!i.values.includes(String(row[i.field] ?? ''))) return false;
  return true;
}

function sortRows(rows, args) {
  if (!args.sort) return rows;
  const dir = args.order === 'desc' ? -1 : 1;
  return rows.slice().sort((a, b) => String(a[args.sort] ?? '').localeCompare(String(b[args.sort] ?? '')) * dir);
}

function paginate(rows, page, perPage) {
  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const start = (page - 1) * perPage;
  const data = rows.slice(start, start + perPage);
  return { data, meta: { page, per_page: perPage, total, total_pages: totalPages, has_next: page < totalPages } };
}

function csvEscape(v) {
  const s = String(v ?? '');
  if (/[",\n]/.test(s)) return '"' + s.replaceAll('"', '""') + '"';
  return s;
}

function pad(s, n) {
  if (s.length > n) return s.slice(0, n - 1) + '…';
  return s + ' '.repeat(n - s.length);
}

function printOutput(result, format) {
  if (format === 'json') {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (format === 'csv') {
    const cols = result.data.length ? Object.keys(result.data[0]) : [];
    console.log(cols.join(','));
    for (const row of result.data) console.log(cols.map(c => csvEscape(row[c])).join(','));
    return;
  }

  const rows = result.data;
  if (!rows.length) {
    console.log('No rows');
    console.log(JSON.stringify(result.meta));
    return;
  }

  const cols = Object.keys(rows[0]);
  const widths = Object.fromEntries(cols.map(c => [c, Math.min(56, Math.max(c.length, ...rows.map(r => String(r[c] ?? '').length)))]));
  const line = cols.map(c => pad(c, widths[c])).join(' | ');
  console.log(line);
  console.log(cols.map(c => '-'.repeat(widths[c])).join('-|-'));
  for (const r of rows) console.log(cols.map(c => pad(String(r[c] ?? ''), widths[c])).join(' | '));
  console.log('\n' + JSON.stringify(result.meta));
}

function normalizeJson(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(normalizeJson);
  if (typeof value === 'object') {
    if (typeof value.toNumber === 'function' && typeof value.toString === 'function') {
      return value.toString();
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeJson(v);
    return out;
  }
  return value;
}

function renderTimestamp(tsValue, args) {
  const raw = Number(tsValue || 0);
  if (!raw || Number.isNaN(raw)) return '';
  if (args.time === 'iso') return new Date(raw * 1000).toISOString();
  return String(raw);
}

async function runSchedule(fileKey, args) {
  await ensureStaticCache(args.refresh);
  await waitForRefreshIdle();

  const txt = `${fileKey}.txt`;
  const fp = path.join(CURRENT_DIR, txt);
  if (!fs.existsSync(fp)) fail('FILE_NOT_FOUND', `Missing GTFS file in cache: ${txt}`);

  const fields = readCsvHeader(fp);
  if (args.schema) {
    const schema = fs.existsSync(SCHEMA_SNAPSHOT) ? JSON.parse(fs.readFileSync(SCHEMA_SNAPSHOT, 'utf8')) : null;
    const details = schema?.files?.[txt]?.columns || [];
    return console.log(JSON.stringify({ file: txt, columns: fields, details }, null, 2));
  }

  const compiled = compileFilters(args);
  const requested = [
    ...compiled.where.map(x => x.field),
    ...compiled.contains.map(x => x.field),
    ...compiled.inList.map(x => x.field),
    ...(args.fields || []),
    ...(args.sort ? [args.sort] : [])
  ];
  validateFields([...new Set(requested)], fields);

  const pageStart = (args.page - 1) * args.perPage;
  const pageEnd = pageStart + args.perPage;

  let total = 0;
  const pageRows = [];
  const allRows = args.sort ? [] : null;

  await streamCsv(fp, async (row) => {
    if (!rowPassesFilters(row, compiled)) return;
    if (args.sort) {
      allRows.push(row);
      return;
    }

    total += 1;
    if (!args.countOnly && total > pageStart && total <= pageEnd) pageRows.push(row);
  });

  let out = pageRows;
  if (args.sort) {
    const sorted = sortRows(allRows, args);
    total = sorted.length;
    out = args.countOnly ? [] : sorted.slice(pageStart, pageEnd);
  }

  if (args.countOnly) {
    console.log(JSON.stringify({ meta: { total } }, null, 2));
    return;
  }

  if (args.fields) out = out.map(r => Object.fromEntries(args.fields.map(f => [f, r[f]])));

  const totalPages = Math.max(1, Math.ceil(total / args.perPage));
  const result = { data: out, meta: { page: args.page, per_page: args.perPage, total, total_pages: totalPages, has_next: args.page < totalPages } };
  printOutput(result, args.format);
}

function buildTripUpdateRow(entity, args) {
  const tu = entity.tripUpdate;
  const row = {
    entity_id: entity.id || '',
    trip_id: tu?.trip?.tripId || '',
    route_id: tu?.trip?.routeId || '',
    start_time: tu?.trip?.startTime || '',
    start_date: tu?.trip?.startDate || '',
    schedule_relationship: String(tu?.trip?.scheduleRelationship ?? ''),
    vehicle_id: tu?.vehicle?.id || '',
    vehicle_label: tu?.vehicle?.label || '',
    stop_time_updates_count: String((tu?.stopTimeUpdate || []).length),
    timestamp: renderTimestamp(tu?.timestamp, args)
  };

  if (args.expand) {
    row.stop_time_updates_json = JSON.stringify(normalizeJson(tu?.stopTimeUpdate || []));
    row.trip_properties_json = JSON.stringify(normalizeJson(tu?.trip || {}));
  }
  if (args.raw) row.raw_json = JSON.stringify(normalizeJson(entity));
  return row;
}

function buildVehicleRow(entity, args) {
  const v = entity.vehicle;
  const row = {
    entity_id: entity.id || '',
    vehicle_id: v?.vehicle?.id || '',
    vehicle_label: v?.vehicle?.label || '',
    trip_id: v?.trip?.tripId || '',
    route_id: v?.trip?.routeId || '',
    current_stop_sequence: String(v?.currentStopSequence || ''),
    stop_id: v?.stopId || '',
    current_status: String(v?.currentStatus ?? ''),
    timestamp: renderTimestamp(v?.timestamp, args),
    latitude: String(v?.position?.latitude || ''),
    longitude: String(v?.position?.longitude || ''),
    bearing: String(v?.position?.bearing || ''),
    speed: String(v?.position?.speed || ''),
    occupancy_status: String(v?.occupancyStatus ?? '')
  };

  if (args.expand) {
    row.position_json = JSON.stringify(normalizeJson(v?.position || {}));
    row.trip_json = JSON.stringify(normalizeJson(v?.trip || {}));
    row.vehicle_json = JSON.stringify(normalizeJson(v?.vehicle || {}));
  }
  if (args.raw) row.raw_json = JSON.stringify(normalizeJson(entity));
  return row;
}

function buildAlertRow(entity, args) {
  const a = entity.alert;
  const row = {
    entity_id: entity.id || '',
    informed_entities_count: String((a?.informedEntity || []).length),
    active_period_start: renderTimestamp(a?.activePeriod?.[0]?.start, args),
    active_period_end: renderTimestamp(a?.activePeriod?.[0]?.end, args),
    cause: String(a?.cause ?? ''),
    effect: String(a?.effect ?? ''),
    severity_level: String(a?.severityLevel ?? ''),
    header: a?.headerText?.translation?.[0]?.text || '',
    description: a?.descriptionText?.translation?.[0]?.text || '',
    url: a?.url?.translation?.[0]?.text || ''
  };

  if (args.expand) {
    row.informed_entities_json = JSON.stringify(normalizeJson(a?.informedEntity || []));
    row.active_periods_json = JSON.stringify(normalizeJson(a?.activePeriod || []));
    row.translations_json = JSON.stringify(normalizeJson({
      header: a?.headerText?.translation || [],
      description: a?.descriptionText?.translation || [],
      url: a?.url?.translation || []
    }));
  }
  if (args.raw) row.raw_json = JSON.stringify(normalizeJson(entity));
  return row;
}

async function runRealtime(cmd, args) {
  const url = REALTIME[cmd];
  if (!url) fail('UNKNOWN_COMMAND', `Unsupported realtime command: ${cmd}`);

  const res = await fetch(url);
  if (!res.ok) fail('FETCH_FAILED', `Realtime endpoint failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const feed = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(buf);

  let rows = [];
  if (cmd === 'translink_tripupdates') {
    rows = feed.entity.filter(e => e.tripUpdate).map(e => buildTripUpdateRow(e, args));
  } else if (cmd === 'translink_vehiclepositions') {
    rows = feed.entity.filter(e => e.vehicle).map(e => buildVehicleRow(e, args));
  } else if (cmd === 'translink_alerts') {
    rows = feed.entity.filter(e => e.alert).map(e => buildAlertRow(e, args));
  }

  const fields = rows.length ? Object.keys(rows[0]) : [];
  const compiled = compileFilters(args);
  const requested = [
    ...compiled.where.map(x => x.field),
    ...compiled.contains.map(x => x.field),
    ...compiled.inList.map(x => x.field),
    ...(args.fields || []),
    ...(args.sort ? [args.sort] : [])
  ];
  validateFields([...new Set(requested)], fields);

  let out = rows.filter((r) => rowPassesFilters(r, compiled));
  out = sortRows(out, args);

  if (args.countOnly) {
    console.log(JSON.stringify({ meta: { total: out.length } }, null, 2));
    return;
  }

  if (args.fields) out = out.map(r => Object.fromEntries(args.fields.map(f => [f, r[f]])));
  const result = paginate(out, args.page, args.perPage);
  printOutput(result, args.format);
}

async function runRefresh() {
  await ensureStaticCache(true);
  const latestLine = fs.existsSync(SCHEMA_HISTORY)
    ? fs.readFileSync(SCHEMA_HISTORY, 'utf8').trim().split('\n').slice(-1)[0]
    : '';
  const latest = latestLine ? JSON.parse(latestLine) : {};

  console.log(JSON.stringify({
    ok: true,
    refreshed_at: nowIso(),
    schema_version: latest.version || null,
    drift: latest.drift || [],
    docs: {
      generated_schema: GENERATED_SCHEMA_DOC,
      skill_targets: SKILL_DOC_TARGETS
    }
  }, null, 2));
}

async function main() {
  const cmd = path.basename(process.argv[1]);
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return showHelp(cmd);

  if (cmd === 'translink_schedule_refresh') return runRefresh();

  if (cmd.startsWith('translink_schedule_')) {
    const key = cmd.replace('translink_schedule_', '');
    if (!STATIC_FILES.has(key)) fail('UNKNOWN_COMMAND', `Unknown schedule command: ${cmd}`);
    return runSchedule(key, args);
  }

  if (REALTIME[cmd]) return runRealtime(cmd, args);

  fail('UNKNOWN_COMMAND', `Unsupported command: ${cmd}`);
}

if (require.main === module) {
  main().catch((err) => fail('UNHANDLED_ERROR', err instanceof Error ? err.message : String(err)));
}
