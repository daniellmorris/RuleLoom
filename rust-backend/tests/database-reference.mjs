import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { dump } from 'js-yaml';
import assert from 'node:assert/strict';

const variants = [
  ['postgres', 'RULELOOM_TEST_POSTGRES', {
    text: `SELECT $1::int4 AS count, $2::text AS value, $3::int8 AS big, $4::boolean AS yes,
      $5::text AS nullable, 42.20::numeric AS amount,
      '{"ids":[1,2]}'::jsonb AS document, decode('00ff','hex') AS bytes,
      DATE '2026-01-02' AS day, TIMESTAMP '2026-01-02 03:04:05.123' AS event_at,
      ARRAY[2,NULL,3]::int4[] AS counts, ARRAY[8,NULL]::int8[] AS large_counts`,
    values: [17, "apostrophe's safe", 8, true, null],
  }],
  ['mysql', 'RULELOOM_TEST_MYSQL', {
    sql: `SELECT CAST(? AS SIGNED) AS count, ? AS value, CAST(? AS DECIMAL(8,2)) AS amount,
      ? AS nullable, JSON_OBJECT('ids', JSON_ARRAY(1,2)) AS document, UNHEX('00ff') AS bytes,
      CAST('2026-01-02' AS DATE) AS day, CAST('2026-01-02 03:04:05.123' AS DATETIME(3)) AS event_at`,
    values: [17, "apostrophe's safe", 35.25, null],
  }],
];
const directory = await mkdtemp(join(tmpdir(), 'ruleloom-databases-'));
try {
  for (const [name, environment, parameters] of variants) {
    if (!process.env[environment]) continue;
    const credential = name === 'postgres' ? 'connectionString' : 'uri';
    const cfg = {
      secrets: { env: { connection: environment } },
      plugins: [{ source: 'file', path: fileURLToPath(new URL(`../../plugins/rule-loom-plugin-${name}`, import.meta.url)) }],
      flows: [{ name: 'query', steps: [{ closure: `${name}.query`, parameters: { [credential]: '${secrets.connection}', ...parameters } }] }],
    };
    const path = join(directory, `${name}.yaml`);
    await writeFile(path, dump(cfg));
    const { stdout } = await promisify(execFile)(process.argv[2], ['run', path, 'query'], {
      env: { ...process.env, TZ: 'UTC' },
    });
    const base = {
      count: 17, value: "apostrophe's safe", nullable: null, document: { ids: [1, 2] },
      bytes: { type: 'Buffer', data: [0, 255] }, day: '2026-01-02T00:00:00.000Z',
      event_at: '2026-01-02T03:04:05.123Z',
    };
    const expected = name === 'postgres'
      ? { rowCount: 1, rows: [{ ...base, amount: '42.20', big: '8', yes: true, counts: [2, null, 3], large_counts: ['8', null] }] }
      : { rows: [{ ...base, amount: '35.25' }] };
    assert.deepEqual(JSON.parse(stdout).lastResult, expected, name);
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
