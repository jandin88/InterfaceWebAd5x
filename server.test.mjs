import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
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
  const start = (slotId, code = 'secret') => fetch(`${url}/api/print`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: 'peca.3mf', code, mappings: [{ toolId: 0, slotId }], leveling: false, flow: true }),
  });
  assert.equal((await start(4, 'incorreto')).status, 403);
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
  assert.equal((await cancel('peca.3mf')).status, 200);
  assert.deepEqual(adjustment.payload, { cmd: 'jobCtl_cmd', args: { jobID: '', action: 'cancel' } });
});
