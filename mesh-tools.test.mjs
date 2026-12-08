import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createMeshTools, parseMeshFile, parseShaperCsv } from './mesh-tools.mjs';
import { panelStore } from './panel-state.mjs';
import { createSshTools } from './ssh-tools.mjs';

const stockMesh = `[include printer.base.cfg]
#*# <---------------------- SAVE_CONFIG ---------------------->
#*# [input_shaper]
#*# shaper_type_x = mzv
#*# [bed_mesh MESH_DATA]
#*# version = 1
#*# points =
#*#   -3.074167, -3.181667, -3.363333, -3.612500, -4.021667
#*#   -2.909167, -3.023333, -3.205833, -3.398333, -3.744167
#*#   -2.820833, -2.928333, -3.084167, -3.322500, -3.647500
#*#   -2.800833, -2.955000, -3.140000, -3.357500, -3.620000
#*#   -2.752500, -2.963333, -3.186667, -3.453333, -3.739167
#*# x_count = 5
#*# y_count = 5
#*# mesh_x_pps = 5
#*# mesh_y_pps = 5
#*# algo = bicubic
#*# tension = 0.2
#*# min_x = 0.0
#*# max_x = 215.0
#*# min_y = 0.0
#*# max_y = 215.0
`;
const snapshot = { name: 'antes', min: [5, 10], max: [210, 200], points: [[0, 0.2], [-0.1, 0]], measuredAt: '2026-02-10T12:00:00Z' };
const calibrationCsv = `freq,psd_x,psd_y,psd_z,psd_xyz,mzv(52.2)
5.0,1.2e3,8e2,0.5,2.0005e3,0.99
7.1,1.3e3,3e2,30,1.630e3,0.96
`;
const command = (tools, selection) => tools.command(selection, (code, data) => ({ code, ...data }));

test('parses AD5X saved probe values and their physical bounds', () => {
  const [mesh] = parseMeshFile(stockMesh);
  assert.equal(mesh.name, 'MESH_DATA');
  assert.deepEqual(mesh.min, [0, 0]);
  assert.deepEqual(mesh.max, [215, 215]);
  assert.equal(mesh.points[4][0], -2.7525);
  assert.equal(mesh.points[0][4], -4.021667);
  assert.throws(() => parseMeshFile(stockMesh.replace('x_count = 5', 'x_count = 6')), /dimensões/);
});

test('preserves recorded dates from normalized JSON and requires valid coordinates', () => {
  assert.deepEqual(parseMeshFile(JSON.stringify(snapshot)), [{ ...snapshot, measuredAt: '2026-02-10T12:00:00.000Z' }]);
  const malformed = [
    { ...snapshot, min: [null, 0] }, { ...snapshot, points: [[0, 1], [0]] },
    { ...snapshot, max: [5, 200] }, { ...snapshot, measuredAt: 'ontem' },
  ];
  for (const invalid of malformed) assert.throws(() => parseMeshFile(JSON.stringify(invalid)));
});

test('reads spectral powers from a Klipper calibration CSV', () => {
  assert.deepEqual(parseShaperCsv(calibrationCsv), {
    columns: ['psd_x', 'psd_y', 'psd_z', 'psd_xyz'],
    rows: [[5, 1200, 800, 0.5, 2000.5], [7.1, 1300, 300, 30, 1630]],
  });
  assert.throws(() => parseShaperCsv(calibrationCsv.replace('1.3e3', '')), /CSV/);
  assert.throws(() => parseShaperCsv('#time,accel_x,accel_y,accel_z\n1,1,2,3'), /frequência/);
});

test('stores dated mesh snapshots and accepts configured SSH sources without a Moonraker connection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ad5x-mesh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'panel.json');
  const ssh = { enabled: true, shaperAxes: ['x'], readMeshConfig: async parse => parse(stockMesh),
    readShaper: async () => calibrationCsv };
  const tools = createMeshTools({ store: panelStore(file), ssh, canRead: async () => true });
  assert.equal((await command(tools, { action: 'importMesh', content: JSON.stringify(snapshot) })).code, 200);
  assert.equal((await command(tools, { action: 'syncMesh' })).code, 200);
  assert.equal((await command(tools, { action: 'syncShaper', axis: 'x' })).code, 200);
  assert.equal((await command(tools, { action: 'syncShaper', axis: 'y' })).code, 409);
  const { snapshots, shaper } = await createMeshTools({ store: panelStore(file) }).status();
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0].source, 'ssh');
  assert.equal(snapshots[1].measuredAt, '2026-02-10T12:00:00.000Z');
  assert.ok(snapshots.every(mesh => new Date(mesh.savedAt).toISOString() === mesh.savedAt));
  assert.equal(shaper.x.rows.length, 2);
});

test('finds a saved AD5X mesh over SSH without an explicit file path', async () => {
  const files = new Map([
    ['/opt/config', null],
    ['/root/printer_data/config', '[printer]\nmax_velocity: 200\n'],
    ['/usr/data/config', stockMesh],
  ]);
  const attempted = [];
  const ssh = createSshTools({ host: 'printer.example', user: 'operator', identityFile: '/keys/printer',
    knownHostsFile: '/keys/known_hosts' }, { spawn(_program, args) {
    const remote = args.at(-1);
    const path = [...files.keys()].find(path => remote.endsWith(`'${path}' 'printer.cfg' '1048576'`));
    assert.ok(path);
    attempted.push(path);
    const contents = files.get(path);
    const child = Readable.from([]);
    child.stdout = Readable.from(contents === null ? [] : [Buffer.from(contents)]);
    child.stdout.once('end', () => child.emit('close', contents === null ? 44 : 0));
    child.kill = () => child.stdout.destroy();
    return child;
  } });
  const tools = createMeshTools({ store: panelStore(), ssh, canRead: () => true });
  assert.equal((await tools.status()).ssh.mesh, true);
  assert.equal(ssh.status().backupAvailable, false);
  assert.deepEqual(attempted, []);
  assert.equal((await command(tools, { action: 'syncMesh' })).code, 200);
  const { snapshots } = await tools.status();
  assert.deepEqual(attempted, [...files.keys()]);
  assert.equal(snapshots[0].source, 'ssh');
  assert.equal(snapshots[0].name, 'MESH_DATA');
  assert.equal(snapshots[0].points[0][0], -3.074167);
});

test('guards fixed Moonraker macros and keeps upstream credentials out of status', async t => {
  let printing = true;
  let permitted = true;
  let sent;
  let requestInProgress;
  let finishRequest;
  const requestStarted = new Promise(resolve => { requestInProgress = resolve; });
  const wait = new Promise(resolve => { finishRequest = resolve; });
  const server = createServer(async (req, res) => {
    assert.equal(req.headers['x-api-key'], 'private-value');
    let result;
    if (req.url === '/printer/gcode/help') {
      result = { BED_MESH_PROFILE: 'Profile control' };
    } else if (req.url === '/printer/objects/list') {
      result = { objects: ['gcode_macro AUTO_FULL_BED_LEVEL'] };
    } else if (req.url === '/printer/objects/query') {
      result = { status: {
        bed_mesh: { profile_name: 'auto', mesh_min: [5, 10], mesh_max: [210, 200],
          probed_matrix: snapshot.points, mesh_matrix: [[9, 9], [9, 9]],
          profiles: { auto: { points: snapshot.points, mesh_params: { min_x: 5, min_y: 10, max_x: 210, max_y: 200 } } } },
        print_stats: { state: printing ? 'printing' : 'standby' }, webhooks: { state: 'ready' },
        idle_timeout: { state: printing ? 'Printing' : 'Idle' }, virtual_sdcard: { is_active: printing },
        pause_resume: { is_paused: false },
      } };
    } else if (req.url === '/printer/gcode/script') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      sent = JSON.parse(Buffer.concat(chunks));
      requestInProgress();
      await wait;
      result = 'ok';
    }
    res.end(JSON.stringify({ result }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { finishRequest(); server.close(); });
  const tools = createMeshTools({ store: panelStore(), moonrakerUrl: `http://127.0.0.1:${server.address().port}`,
    moonrakerKey: 'private-value', canRead: async () => true, canMutate: async () => permitted });

  const state = await tools.status();
  assert.deepEqual(state.moonraker.active.points, snapshot.points);
  assert.equal(state.moonraker.profiles[0].name, 'auto');
  assert.equal(state.moonraker.canRun, false);
  assert.doesNotMatch(JSON.stringify(state), /private-value|127\.0\.0\.1/);
  assert.equal((await command(tools, { action: 'saveMoonrakerMesh' })).code, 200);
  const level = { action: 'runMacro', macro: 'level', bed: 60, nozzle: 225 };
  assert.equal((await command(tools, level)).code, 409);
  printing = false;
  permitted = false;
  assert.equal((await command(tools, level)).code, 409);
  permitted = true;
  assert.equal((await command(tools, { ...level, macro: 'G28' })).code, 400);
  assert.equal((await command(tools, { ...level, bed: '60\nG28' })).code, 400);
  assert.equal((await command(tools, { action: 'runMacro', macro: 'loadProfile', profile: 'auto\nG28' })).code, 400);
  assert.equal((await command(tools, { action: 'runMacro', macro: 'saveProfile', profile: 'auto' })).code, 409);
  assert.equal(sent, undefined);
  const running = command(tools, level);
  await requestStarted;
  assert.equal(tools.busy(), true);
  assert.equal((await command(tools, level)).code, 409);
  assert.deepEqual(sent, { script: 'AUTO_FULL_BED_LEVEL EXTRUDER_TEMP=225 BED_TEMP=60 PROFILE=painel SAVE=0' });
  finishRequest();
  assert.equal((await running).code, 200);
  assert.equal(tools.busy(), false);
});
