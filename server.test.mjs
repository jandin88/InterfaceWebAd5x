import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { dashboard } from './server.mjs';

test('consulta a impressora via POST e expõe somente os dados do painel', async (t) => {
  let printerCode = 0;
  let preview = Buffer.alloc(54);
  preview.write('BM');
  const printer = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/getThum') {
      res.setHeader('Content-Type', 'image/bmp');
      return res.end(preview);
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/gcodeThumb' && req.method === 'POST') {
      const input = JSON.parse(body);
      return res.end(JSON.stringify(input.fileName === 'teste.3mf' && input.checkCode === 'secret'
        ? { code: 0, imageData: preview.toString('base64') } : { code: 3 }));
    }
    const expected = req.method === 'POST' && body === '{"serialNumber":"serial","checkCode":"secret"}';
    const data = !expected || printerCode ? { code: printerCode || 1, message: 'private' } : req.url === '/detail'
      ? { code: 0, detail: { status: 'printing', printProgress: 0.45, flashRegisterCode: 'private', matlStationInfo: { currentSlot: 4, slotInfos: [{ slotId: 1, hasFilament: true, materialName: 'PLA' }, { slotId: 4, hasFilament: true, materialName: 'PETG' }] } } }
      : { code: 0, gcodeListDetail: [{ gcodeFileName: 'teste.3mf', printingTime: 3600 }] };
    res.end(JSON.stringify(data));
  }).listen(0, '127.0.0.1');
  t.after(() => printer.close());
  await once(printer, 'listening');
  const app = dashboard({ origin: `http://127.0.0.1:${printer.address().port}`, serialNumber: 'serial', checkCode: 'secret' }).listen(0, '127.0.0.1');
  t.after(() => app.close());
  await once(app, 'listening');
  const url = `http://127.0.0.1:${app.address().port}`;
  const page = await fetch(url);
  assert.match(await page.text(), /id="job-preview"/);
  assert.match(page.headers.get('content-security-policy'), /img-src 'self'/);
  const thumbnail = await fetch(`${url}/api/thumbnail`);
  assert.equal(thumbnail.status, 200);
  assert.equal(thumbnail.headers.get('content-type'), 'image/bmp');
  assert.deepEqual(Buffer.from(await thumbnail.arrayBuffer()), preview);
  const fileImage = await fetch(`${url}/api/file-thumbnail?name=teste.3mf`);
  assert.equal(fileImage.headers.get('content-type'), 'image/bmp');
  assert.deepEqual(Buffer.from(await fileImage.arrayBuffer()), preview);
  assert.equal((await fetch(`${url}/api/file-thumbnail?name=ausente.3mf`)).status, 204);
  preview = Buffer.alloc(0);
  assert.equal((await fetch(`${url}/api/thumbnail`)).status, 204);
  const status = await (await fetch(`${url}/api/status`)).json();
  assert.equal(status.progress, 45);
  assert.equal(status.slots[0].material, 'PLA');
  assert.deepEqual(status.slots.map(slot => slot.id), [0, 3]);
  assert.equal(status.activeSlot, 3);
  assert.doesNotMatch(JSON.stringify(status), /private|secret/);
  assert.equal((await (await fetch(`${url}/api/files`)).json())[0].name, 'teste.3mf');
  assert.equal((await fetch(`${url}/api/status`, { method: 'POST' })).status, 405);
  const diagnose = async () => {
    const response = await fetch(`${url}/api/diagnostics`);
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.doesNotMatch(JSON.stringify(report), /private|secret|127\.0\.0\.1/);
    return report;
  };
  assert.deepEqual((await diagnose()).map(check => check.status), ['ok', 'ok', 'ok']);
  printerCode = 1;
  assert.equal((await fetch(`${url}/api/status`)).status, 502);
  const refusedCredentials = await diagnose();
  assert.deepEqual(refusedCredentials.map(check => check.status), ['ok', 'ok', 'error']);
  assert.match(refusedCredentials[2].message, /credenciais/i);
  printerCode = -2;
  assert.match((await diagnose())[2].message, /modo LAN/i);
  await new Promise(resolve => printer.close(resolve));
  assert.deepEqual((await diagnose()).map(check => check.status), ['ok', 'error', 'skipped']);
});

test('inicia arquivo salvo com os canais IFS validados', async (t) => {
  let command;
  let adjustment;
  let state = 'ready';
  const printer = createServer(async (req, res) => {
    const body = JSON.parse(await Array.fromAsync(req).then(chunks => Buffer.concat(chunks).toString()));
    const responses = {
      '/detail': { detail: { status: state, printFileName: 'peca.3mf', matlStationInfo: { slotInfos: [
        { slotId: 4, hasFilament: true, materialName: 'PETG', materialColor: '#112233' },
      ] } } },
      '/gcodeList': { gcodeListDetail: [{ gcodeFileName: 'peca.3mf', gcodeToolCnt: 1, gcodeToolDatas: [
        { toolId: 0, materialName: 'PETG', materialColor: '#ABCDEF' },
      ] }] },
    };
    if (req.url === '/printGcode') command = body;
    if (req.url === '/control') adjustment = body;
    res.end(JSON.stringify({ code: 0, ...responses[req.url] }));
  }).listen(0, '127.0.0.1');
  t.after(() => printer.close());
  await once(printer, 'listening');
  const app = dashboard({ origin: `http://127.0.0.1:${printer.address().port}`, serialNumber: 'serial', checkCode: 'secret' }).listen(0, '127.0.0.1');
  t.after(() => app.close());
  await once(app, 'listening');
  const url = `http://127.0.0.1:${app.address().port}`;
  const start = (slotId, requestOrigin = url) => fetch(`${url}/api/print`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: requestOrigin },
    body: JSON.stringify({ fileName: 'peca.3mf', mappings: [{ toolId: 0, slotId }], leveling: false, flow: true }),
  });
  assert.equal((await start(4, 'http://example.test')).status, 403);
  assert.equal(command, undefined);
  assert.equal((await start(1)).status, 409);
  state = 'printing';
  assert.equal((await start(4)).status, 409);
  assert.equal(command, undefined);
  state = 'ready';
  assert.equal((await start(4)).status, 200);
  assert.equal((await start(4)).status, 409);
  assert.deepEqual(command.materialMappings, [{ toolId: 0, slotId: 4, materialName: 'PETG', toolMaterialColor: '#ABCDEF', slotMaterialColor: '#112233' }]);
  assert.equal(command.gcodeToolCnt, 1);
  assert.equal(command.useMatlStation, true);
  assert.equal(command.checkCode, 'secret');
  assert.equal(command.levelingBeforePrint, false);
  assert.equal(command.flowCalibration, true);
  const adjust = (setting, value, requestOrigin = url) => fetch(`${url}/api/adjust`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: requestOrigin }, body: JSON.stringify({ setting, value }),
  });
  assert.equal((await adjust('speed', 110, 'http://example.test')).status, 403);
  assert.equal((await adjust('speed', 110)).status, 409);
  state = 'printing';
  assert.equal((await adjust('nozzle', 999)).status, 400);
  assert.equal(adjustment, undefined);
  assert.equal((await adjust('speed', 110)).status, 200);
  assert.equal(adjustment.checkCode, 'secret');
  assert.deepEqual(adjustment.payload, { cmd: 'printerCtl_cmd', args: { speed: 110 } });
  assert.equal((await adjust('nozzle', 220)).status, 200);
  assert.deepEqual(adjustment.payload, { cmd: 'temperatureCtl_cmd', args: { rightNozzle: 220 } });
  assert.equal((await adjust('bed', 65)).status, 200);
  assert.deepEqual(adjustment.payload.args, { platform: 65 });
  assert.equal((await adjust('fan', 0)).status, 200);
  assert.deepEqual(adjustment.payload.args, { coolingFan: 0 });
  const cancel = (fileName, requestOrigin = url) => fetch(`${url}/api/cancel`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: requestOrigin }, body: JSON.stringify({ fileName }),
  });
  assert.equal((await cancel('peca.3mf', 'http://example.test')).status, 403);
  assert.equal((await cancel('outro.3mf')).status, 409);
  state = 'ready';
  assert.equal((await cancel('peca.3mf')).status, 409);
  assert.deepEqual(adjustment.payload.args, { coolingFan: 0 });
  state = 'pause';
  const job = (action, fileName = 'peca.3mf') => fetch(`${url}/api/job`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ action, fileName }),
  });
  assert.equal((await job('pause')).status, 409);
  assert.equal((await job('resume', 'outro.3mf')).status, 409);
  assert.equal((await job('resume')).status, 200);
  assert.deepEqual(adjustment.payload, { cmd: 'jobCtl_cmd', args: { jobID: '', action: 'continue' } });
  state = 'printing';
  assert.equal((await job('pause')).status, 200);
  assert.deepEqual(adjustment.payload.args, { jobID: '', action: 'pause' });
  state = 'pause';
  assert.equal((await cancel('peca.3mf')).status, 200);
  assert.deepEqual(adjustment.payload, { cmd: 'jobCtl_cmd', args: { jobID: '', action: 'cancel' } });
});

test('guarda fila, estoque e histórico no servidor e revalida a fila antes de imprimir', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ad5x-test-'));
  let state = 'ready';
  let printFileName = '';
  let materialColor = '#112233';
  let starts = 0;
  let printer;
  let app;
  t.after(async () => {
    if (app?.listening) await new Promise(resolve => app.close(resolve));
    if (printer?.listening) await new Promise(resolve => printer.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  printer = createServer((req, res) => {
    req.resume();
    if (req.url === '/printGcode') starts++;
    res.end(JSON.stringify({ code: 0, detail: { status: state, printFileName, matlStationInfo: { slotInfos: [
      { slotId: 2, hasFilament: true, materialName: 'PETG', materialColor },
    ] } }, gcodeListDetail: ['peca.3mf', 'base.3mf'].map(gcodeFileName => ({
      gcodeFileName, gcodeToolCnt: 1, gcodeToolDatas: [{ toolId: 0, materialName: 'PETG', materialColor: '#112233', filamentWeight: 70 }],
    })) }));
  }).listen(0, '127.0.0.1');
  await once(printer, 'listening');
  let url;
  async function startPanel() {
    app = dashboard({ origin: `http://127.0.0.1:${printer.address().port}`, serialNumber: 'serial', checkCode: 'secret',
      stateFile: join(dir, 'state.json'), pollMs: 50 }).listen(0, '127.0.0.1');
    await once(app, 'listening');
    url = `http://127.0.0.1:${app.address().port}`;
  }
  await startPanel();
  const get = async path => (await fetch(`${url}/api/${path}`)).json();
  const post = (path, body, origin = url) => fetch(`${url}/api/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
  });
  const waitForJob = async predicate => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const snapshot = await get('panel');
      if (snapshot.history.some(predicate)) return snapshot;
      await delay(50);
    }
    assert.fail('O histórico não registrou o evento da impressora');
  };
  assert.equal((await get('files'))[0].tools[0].weight, 70);
  assert.equal((await post('queue', { action: 'add', fileName: 'peca.3mf' }, 'http://example.test')).status, 403);
  assert.equal((await post('stock', { slotId: 2, grams: -10, color: materialColor, material: 'PETG' })).status, 400);
  assert.equal((await post('stock', { slotId: 2, grams: 90, color: materialColor, material: 'PETG' })).status, 200);
  assert.equal((await post('queue', { action: 'add', fileName: 'peca.3mf' })).status, 200);
  assert.equal((await post('queue', { action: 'add', fileName: 'base.3mf' })).status, 200);
  const [first, second] = (await get('panel')).queue;
  assert.equal((await post('queue', { action: 'up', id: second.id })).status, 200);
  assert.equal(starts, 0);

  await new Promise(resolve => app.close(resolve));
  await startPanel();
  const snapshot = await get('panel');
  assert.equal(snapshot.stock[2].grams, 90);
  assert.deepEqual(snapshot.queue.map(item => item.fileName), ['base.3mf', 'peca.3mf']);
  const print = { queueId: first.id, fileName: first.fileName, mappings: [{ toolId: 0, slotId: 2, slotColor: materialColor }] };
  materialColor = '#445566';
  assert.equal((await post('print', print)).status, 409);
  assert.equal((await get('panel')).queue.length, 2);
  materialColor = '#112233';
  assert.equal((await post('print', print)).status, 200);
  assert.equal(starts, 1);
  assert.deepEqual((await get('panel')).queue.map(item => item.id), [second.id]);
  assert.equal((await post('queue', { action: 'remove', id: second.id })).status, 200);
  assert.equal((await get('panel')).queue.length, 0);

  printFileName = 'peca.3mf';
  state = 'printing';
  await waitForJob(job => job.state === 'printing');
  state = 'canceling';
  await waitForJob(job => job.events.some(event => event.state === 'canceling'));
  state = 'pause';
  await waitForJob(job => !job.endedAt && job.state === 'pause');
  state = 'completed';
  await waitForJob(job => job.endedAt && job.state === 'completed');
  await new Promise(resolve => app.close(resolve));
  await startPanel();
  const { history } = await get('panel');
  assert.equal(history.length, 1);
  assert.deepEqual(history[0].events.map(event => event.state), ['printing', 'canceling', 'pause', 'completed']);
});
