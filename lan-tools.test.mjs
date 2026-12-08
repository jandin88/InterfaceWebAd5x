import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import test from 'node:test';
import { createLanTools } from './lan-tools.mjs';

const confirm = { clearArea: true, hotArea: true, homed: true };

function fixture(options = {}) {
  const requests = [];
  const printer = { state: 'ready', error: '', file: '', firmware: 'v1.2.1', homeSupported: true, nozzle: 210, bed: 24, slots: [] };
  const detail = {
    moveCtrl: 1, extrudeCtrl: 1, zAxisCompensation: 0.1,
    matlStationInfo: {
      stateAction: 0, currentSlot: 2, currentLoadSlot: 0, stateStep: 0,
      slotInfos: [{ slotId: 2, hasFilament: true }, { slotId: 4, hasFilament: false }],
    },
  };
  const tools = createLanTools({
    readPrinter: async () => ({ printer, detail }),
    control: async (...request) => {
      requests.push(request);
      return 0;
    },
    canBegin: () => true,
    ...options,
  });
  const command = selection => tools.command(selection, (status, body) => ({ status, ...body }));
  return { tools, command, detail, printer, requests };
}

test('calibration acknowledgement stays pending until a calibration is seen', async () => {
  const { command, tools, printer, requests } = fixture();
  assert.equal((await command({ action: 'level' })).status, 400);
  assert.equal((await command({ action: 'level', ...confirm })).status, 200);
  assert.deepEqual(requests, [['calibration_cmd', { levelingDetection: 'open', vibrationCompensation: 'close' }]]);
  assert.equal(tools.busy(), true);
  assert.equal((await tools.status()).activity.phase, 'accepted');
  assert.equal((await command({ action: 'vibration', ...confirm })).status, 409);
  printer.state = 'calibrate_doing';
  assert.deepEqual((await tools.status()).activity, { kind: 'level', phase: 'running' });
  assert.deepEqual(tools.snapshot().activity, { kind: 'level', phase: 'running' });
  printer.state = 'ready';
  assert.equal((await tools.status()).activity.phase, 'finished');
  assert.equal(tools.busy(), false);
  assert.equal((await command({ action: 'vibration', ...confirm })).status, 200);
  assert.deepEqual(requests[1], ['calibration_cmd', { levelingDetection: 'close', vibrationCompensation: 'open' }]);
});

test('the existing printer operations guard prevents competing LAN commands', async () => {
  const { command, requests } = fixture({ canBegin: () => false });
  assert.equal((await command({ action: 'level', ...confirm })).status, 409);
  assert.deepEqual(requests, []);
});

test('calibration can follow generic busy state only before a different file appears', async () => {
  const { command, tools, printer, detail } = fixture();
  printer.file = 'previous.gcode';
  assert.equal((await command({ action: 'level', ...confirm })).status, 200);
  printer.state = 'busy';
  tools.observe({ printer, detail });
  assert.equal(tools.snapshot().activity.phase, 'running');
  assert.equal(tools.busy(), true);
  printer.state = 'ready';
  tools.observe({ printer, detail });
  assert.equal(tools.snapshot().activity.phase, 'finished');
  assert.equal(tools.busy(), false);

  assert.equal((await command({ action: 'level', ...confirm })).status, 200);
  printer.state = 'busy';
  printer.file = 'next.gcode';
  tools.observe({ printer, detail });
  assert.equal(tools.snapshot().activity.phase, 'unconfirmed');
});

test('plate confirmation is valid only after finishing or canceling', async () => {
  const { command, printer, requests } = fixture();
  assert.equal((await command({ action: 'clear-plate', ...confirm })).status, 409);
  printer.state = 'cancel';
  assert.equal((await command({ action: 'clear-plate' })).status, 400);
  assert.equal((await command({ action: 'clear-plate', ...confirm })).status, 200);
  assert.deepEqual(requests, [['stateCtrl_cmd', { action: 'setClearPlatform' }]]);
});

test('IFS edits send sanitized metadata only to a reported slot', async () => {
  const { command, requests } = fixture();
  assert.equal((await command({ action: 'ifs-config', slot: 2, material: ' PETG ', color: '#ffeedd' })).status, 200);
  assert.equal((await command({ action: 'ifs-config', slot: 1, material: 'PLA', color: '#fef043' })).status, 409);
  assert.equal((await command({ action: 'ifs-config', slot: 2, material: 'PLA', color: 'red' })).status, 400);
  assert.deepEqual(requests, [['msConfig_cmd', { slot: 2, mt: 'PETG', rgb: 'FFEEDD' }]]);
});

test('IFS load tracks the observed station action and rejects empty slots', async () => {
  const { command, tools, detail, requests } = fixture();
  assert.equal((await command({ action: 'ifs-load', slot: 4, ...confirm })).status, 409);
  assert.equal((await command({ action: 'ifs-load', slot: 2, ...confirm })).status, 200);
  assert.deepEqual(requests, [['ms_cmd', { slot: 2, action: 0 }]]);
  assert.equal((await tools.status()).activity.phase, 'accepted');
  Object.assign(detail.matlStationInfo, { stateAction: 1, currentLoadSlot: 2, stateStep: 2 });
  assert.deepEqual((await tools.status()).activity, { kind: 'ifs-load', phase: 'running', slot: 2 });
  Object.assign(detail.matlStationInfo, { stateAction: 1, currentLoadSlot: 2, stateStep: 6 });
  assert.equal((await tools.status()).activity.phase, 'running');
  Object.assign(detail.matlStationInfo, { stateAction: 0, currentLoadSlot: 0, stateStep: 0 });
  assert.equal((await tools.status()).activity.phase, 'finished');
});

test('unloading and manual extrusion require a measured hot nozzle and an explicit confirmation', async () => {
  const { command, printer, requests } = fixture();
  printer.nozzle = 31;
  assert.equal((await command({ action: 'ifs-unload', slot: 2, ...confirm })).status, 409);
  assert.equal((await command({ action: 'extrude', delta: -5, ...confirm })).status, 409);
  printer.nozzle = 210;
  assert.equal((await command({ action: 'extrude', delta: -5, clearArea: true })).status, 400);
  assert.equal((await command({ action: 'extrude', delta: -5, ...confirm })).status, 200);
  assert.equal((await command({ action: 'ifs-unload', slot: 4, ...confirm })).status, 409);
  assert.equal((await command({ action: 'ifs-unload', slot: 2, ...confirm })).status, 200);
  assert.deepEqual(requests, [['extrudeCtrl_cmd', { axis: 'e', delta: -5 }], ['ms_cmd', { slot: 2, action: 1 }]]);
});

test('standalone temperature changes are bounded and update only the named heater', async () => {
  const { command, printer, requests } = fixture();
  assert.equal((await command({ action: 'set-temperature', heater: 'nozzle', value: 200 })).status, 400);
  assert.equal((await command({ action: 'set-temperature', heater: 'nozzle', value: 266, ...confirm })).status, 400);
  assert.equal((await command({ action: 'set-temperature', heater: 'bed', value: 101, ...confirm })).status, 400);
  assert.equal((await command({ action: 'set-temperature', heater: 'bed', value: 65, ...confirm })).status, 200);
  assert.equal((await command({ action: 'set-temperature', heater: 'nozzle', value: 200, ...confirm })).status, 200);
  assert.equal((await command({ action: 'set-temperature', heater: 'nozzle', value: 0 })).status, 200);
  printer.state = 'printing';
  assert.equal((await command({ action: 'set-temperature', heater: 'nozzle', value: 0 })).status, 409);
  assert.deepEqual(requests, [
    ['temperatureCtl_cmd', { platform: 65 }],
    ['temperatureCtl_cmd', { rightNozzle: 200 }],
    ['temperatureCtl_cmd', { rightNozzle: 0 }],
  ]);
});

test('Z trim adds only a small adjustment to the latest active job offset', async () => {
  const { command, printer, requests } = fixture();
  assert.equal((await command({ action: 'z-trim', delta: 0.05, ...confirm })).status, 409);
  Object.assign(printer, { state: 'printing', file: 'part.gcode' });
  assert.equal((await command({ action: 'z-trim', delta: 1, ...confirm })).status, 400);
  assert.equal((await command({ action: 'z-trim', delta: 0.05, ...confirm })).status, 200);
  assert.deepEqual(requests, [['printerCtl_cmd', { zAxisCompensation: 0.15 }]]);
});

test('stock AD5X timer stays disabled even when shared firmware fields are present', async () => {
  const { command, tools, detail, requests } = fixture();
  Object.assign(detail, { autoShutdown: 'close', autoShutdownTime: 30 });
  assert.equal((await tools.status()).shutdown, null);
  assert.equal((await command({ action: 'shutdown', enabled: true, minutes: 30 })).status, 409);
  assert.deepEqual(requests, []);
});

test('opted-in shutdown reports whether the timer was observed in firmware', async () => {
  const calls = [];
  const { command, detail } = fixture({ allowShutdown: true, control: async (cmd, args) => {
    calls.push([cmd, args]);
    detail.autoShutdown = 'open';
    detail.autoShutdownTime = args.shutdownAfterTime;
    return 0;
  } });
  Object.assign(detail, { autoShutdown: 'close', autoShutdownTime: 30 });
  const result = await command({ action: 'shutdown', enabled: true, minutes: 45 });
  assert.equal(result.verified, true);
  assert.deepEqual(calls, [['delayClose_cmd', { automaticShutdown: 'open', shutdownAfterTime: 45 }]]);
});

async function fakeTcp(t, position, mode = 'READY') {
  const frames = [];
  const server = createServer(socket => {
    let buffered = '';
    socket.on('data', chunk => {
      buffered += chunk;
      const lines = buffered.split('\r\n');
      buffered = lines.pop();
      for (const line of lines) {
        frames.push(line);
        const command = line.match(/^~(M\d+)/)?.[1];
        const reply = {
          M601: 'Control Success V2.1.\r\n',
          M119: `MachineStatus: READY\r\nMoveMode: ${mode}\r\n`,
          M114: `X:${position.x.toFixed(3)} Y:50.000 Z:10.000 A:0.000 B:0\r\n`,
          M602: 'Control Release.\r\n',
        }[command];
        if (reply) {
          socket.write(`CMD ${command} Received.\r\n${reply}o`);
          socket.write('k\r\n');
        }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { port: server.address().port, frames };
}

test('jog confirms motion using TCP position before and after the bounded HTTP command', async t => {
  const position = { x: 55 };
  const tcp = await fakeTcp(t, position);
  const calls = [];
  const { command } = fixture({ printerHost: '127.0.0.1', tcpPort: tcp.port, control: async (...args) => {
    calls.push(args);
    position.x -= 5;
    return 0;
  } });
  assert.equal((await command({ action: 'jog', axis: 'x', delta: -5, clearArea: true })).status, 400);
  const result = await command({ action: 'jog', axis: 'x', delta: -5, ...confirm });
  assert.equal(result.status, 200);
  assert.equal(result.verified, true);
  assert.equal(result.position.x, 50);
  assert.deepEqual(calls, [['moveCtrl_cmd', { axis: 'x', delta: -5 }]]);
  assert.deepEqual(tcp.frames, ['~M601 S1', '~M119', '~M114', '~M602', '~M601 S1', '~M119', '~M114', '~M602']);
});

test('jog refuses TCP HOMING mode and movement outside the build volume', async t => {
  const homingTcp = await fakeTcp(t, { x: 55 }, 'HOMING');
  const unsettled = fixture({ printerHost: '127.0.0.1', tcpPort: homingTcp.port });
  assert.equal((await unsettled.command({ action: 'jog', axis: 'x', delta: -5, ...confirm })).status, 409);
  assert.deepEqual(unsettled.requests, []);
  const readyTcp = await fakeTcp(t, { x: 1 });
  const range = fixture({ printerHost: '127.0.0.1', tcpPort: readyTcp.port });
  assert.equal((await range.command({ action: 'jog', axis: 'x', delta: -5, ...confirm })).status, 409);
  assert.deepEqual(range.requests, []);
});

test('a jog HTTP acknowledgement alone cannot confirm movement', async t => {
  const tcp = await fakeTcp(t, { x: 55 });
  const { command, requests } = fixture({ printerHost: '127.0.0.1', tcpPort: tcp.port });
  const result = await command({ action: 'jog', axis: 'x', delta: 5, ...confirm });
  assert.equal(result.status, 502);
  assert.deepEqual(requests, [['moveCtrl_cmd', { axis: 'x', delta: 5 }]]);
});
