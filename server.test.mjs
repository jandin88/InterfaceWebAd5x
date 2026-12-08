import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { dashboard } from './server.mjs';
import { observeJob, planFilament, registerFilamentPlan } from './panel-state.mjs';
import { currentPrintInputs, estimatePrintCosts } from './public/print-cost.mjs';

test('estima energia em kWh e soma os custos conhecidos da impressão atual', () => {
  const settings = { filamentPriceCentsPerKg: 7000, energy: { watts: 120, centsPerKwh: 100 } };
  const printer = { file: '/data/peca.3mf', state: 'printing', elapsed: 1800, remaining: 5400 };
  const model = { name: 'peca.3mf', weight: 125, time: 7200 };
  assert.deepEqual(estimatePrintCosts(currentPrintInputs(printer, [model]), settings), {
    filamentCents: 875, kwh: 0.24, energyCents: 24, totalCents: 899,
  });
  assert.deepEqual(estimatePrintCosts(currentPrintInputs(printer, []), settings), {
    filamentCents: null, kwh: 0.24, energyCents: 24, totalCents: null,
  });
  assert.deepEqual(estimatePrintCosts({ weight: 125, time: null }, settings), {
    filamentCents: 875, kwh: null, energyCents: null, totalCents: null,
  });
});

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

test('persiste os dados do painel e revalida a fila antes de imprimir', async (t) => {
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
      { slotId: 4, hasFilament: true, materialName: 'PETG', materialColor: '#006611' },
    ] } }, gcodeListDetail: [
      { gcodeFileName: 'peca.3mf', totalFilamentWeight: 85, filamentWeight: 70 },
      { gcodeFileName: 'base.3mf', totalFilamentWeight: 0, filamentWeight: 70 },
      { gcodeFileName: 'sem-peso.3mf' },
    ].map(({ gcodeFileName, totalFilamentWeight, filamentWeight }) => ({
      gcodeFileName, totalFilamentWeight, gcodeToolCnt: gcodeFileName === 'peca.3mf' ? 2 : 1,
      gcodeToolDatas: [{ toolId: 0, materialName: 'PETG', materialColor: '#112233', filamentWeight },
        ...(gcodeFileName === 'peca.3mf' ? [{ toolId: 1, materialName: 'PETG', materialColor: '#006611', filamentWeight: 15.25 }] : [])],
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
  const files = await get('files');
  assert.equal(files[0].tools[0].weight, 70);
  assert.deepEqual(files.map(file => file.weight), [85, 70, null]);
  assert.equal((await get('panel')).filamentPriceCentsPerKg, 7000);
  assert.equal((await post('maintenance', { action: 'filament-price', centsPerKg: -1 })).status, 400);
  assert.equal((await post('maintenance', { action: 'filament-price', centsPerKg: 8250.5 })).status, 400);
  assert.equal((await post('maintenance', { action: 'filament-price', centsPerKg: 8250 })).status, 200);
  assert.deepEqual((await get('panel')).energy, { watts: 120, centsPerKwh: 100 });
  assert.equal((await post('maintenance', { action: 'energy', watts: 0, centsPerKwh: 100 })).status, 400);
  assert.equal((await post('maintenance', { action: 'energy', watts: 180, centsPerKwh: -1 })).status, 400);
  assert.equal((await post('maintenance', { action: 'energy', watts: 180, centsPerKwh: 150 })).status, 200);
  assert.equal((await post('queue', { action: 'add', fileName: 'peca.3mf' }, 'http://example.test')).status, 403);
  assert.equal((await post('stock', { slotId: 2, grams: -10, color: materialColor, material: 'PETG' })).status, 400);
  assert.equal((await post('stock', { slotId: 2, grams: 90, color: materialColor, material: 'PETG' })).status, 200);
  assert.equal((await post('stock', { slotId: 4, grams: 600, color: '#006611', material: 'PETG' })).status, 200);
  assert.deepEqual((await get('panel')).preparation, { leveling: true, flow: false });
  assert.equal((await post('maintenance', { action: 'preparation', leveling: false, flow: true })).status, 200);
  assert.equal((await post('queue', { action: 'add', fileName: 'peca.3mf' })).status, 200);
  assert.equal((await post('queue', { action: 'add', fileName: 'base.3mf' })).status, 200);
  const [first, second] = (await get('panel')).queue;
  assert.equal((await post('queue', { action: 'up', id: second.id })).status, 200);
  assert.equal(starts, 0);

  await new Promise(resolve => app.close(resolve));
  await startPanel();
  const snapshot = await get('panel');
  assert.equal(snapshot.filamentPriceCentsPerKg, 8250);
  assert.deepEqual(snapshot.energy, { watts: 180, centsPerKwh: 150 });
  assert.deepEqual(snapshot.preparation, { leveling: false, flow: true });
  assert.equal(snapshot.stock[2].grams, 90);
  assert.deepEqual(snapshot.queue.map(item => item.fileName), ['base.3mf', 'peca.3mf']);
  const print = { queueId: first.id, fileName: first.fileName, mappings: [
    { toolId: 0, slotId: 2, slotColor: materialColor }, { toolId: 1, slotId: 4, slotColor: '#006611' },
  ] };
  materialColor = '#445566';
  assert.equal((await post('print', print)).status, 409);
  assert.equal((await get('panel')).queue.length, 2);
  materialColor = '#112233';
  assert.equal((await post('print', print)).status, 200);
  assert.equal(starts, 1);
  assert.deepEqual((await get('panel')).queue.map(item => item.id), [second.id]);
  assert.equal((await post('queue', { action: 'remove', id: second.id })).status, 200);
  assert.equal((await get('panel')).queue.length, 0);

  printFileName = '/data/peca.3mf';
  state = 'printing';
  await waitForJob(job => job.state === 'printing');
  state = 'canceling';
  await waitForJob(job => job.events.some(event => event.state === 'canceling'));
  state = 'pause';
  const paused = await waitForJob(job => !job.endedAt && job.state === 'pause');
  assert.equal(paused.stock[2].grams, 90);
  assert.equal(paused.stock[4].grams, 600);
  await new Promise(resolve => app.close(resolve));
  await startPanel();
  printFileName = 'peca.3mf';
  state = 'completed';
  const completed = await waitForJob(job => job.endedAt && job.state === 'completed');
  assert.equal(completed.stock[2].grams, 20);
  assert.equal(completed.stock[4].grams, 584.75);
  await new Promise(resolve => app.close(resolve));
  await startPanel();
  await get('status');
  const { history, stock } = await get('panel');
  assert.equal(stock[2].grams, 20);
  assert.equal(stock[4].grams, 584.75);
  assert.equal(history.length, 1);
  assert.deepEqual(history[0].events.map(event => event.state), ['printing', 'canceling', 'pause', 'completed']);
  assert.deepEqual(history[0].filamentUsage, [
    { slotId: 2, grams: 70, status: 'applied', remaining: 20 },
    { slotId: 4, grams: 15.25, status: 'applied', remaining: 584.75 },
  ]);
});

test('preserva o saldo de uma bobina recadastrada e de impressões sem conclusão confirmada', () => {
  const file = { name: 'peca.3mf', tools: [{ weight: null }], weight: 45 };
  const slots = [{ id: 1, loaded: true, material: 'PETG', color: '#112233' }];
  const stock = { 2: { grams: 600, material: 'PETG', color: '#112233', revision: 'primeira' } };
  const data = { history: [], stock };
  const reading = { file: file.name, slots };
  const plan = () => planFilament(stock, file, [{ slotId: 2 }], slots);
  registerFilamentPlan(data, file.name, plan(), 100);
  observeJob(data, { ...reading, state: 'printing' }, 101);
  stock[2] = { ...stock[2], grams: 1000, revision: 'nova' };
  observeJob(data, { ...reading, state: 'completed' }, 200);
  assert.equal(stock[2].grams, 1000);
  assert.deepEqual(data.history[0].filamentUsage, [{ slotId: 2, grams: 45, status: 'spool-changed' }]);

  observeJob(data, { ...reading, file: '', state: 'ready' }, 300);
  registerFilamentPlan(data, file.name, plan(), 301);
  observeJob(data, { ...reading, state: 'printing' }, 302);
  observeJob(data, { ...reading, state: 'cancel' }, 400);
  observeJob(data, { ...reading, file: '', state: 'ready' }, 500);
  assert.equal(stock[2].grams, 1000);
  assert.deepEqual(data.history[0].filamentUsage, [{ slotId: 2, grams: 45, status: 'unfinished' }]);

  observeJob(data, { ...reading, state: 'printing' }, 501);
  observeJob(data, { ...reading, state: 'completed' }, 600);
  assert.equal(stock[2].grams, 1000);
  assert.equal(data.history[0].filamentUsage, undefined);
});

test('expõe a tela de manutenção e limita o retorno dos eixos ao estado pronto', async (t) => {
  let state = 'calibrate_doing';
  let firmwareVersion = '1.1.6';
  let lightStatus = 'close';
  let command;
  const printer = createServer(async (req, res) => {
    const input = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    if (req.url === '/control') {
      command = input.payload;
      if (input.payload.cmd === 'lightControl_cmd') lightStatus = input.payload.args.status;
    }
    res.end(JSON.stringify({ code: 0, detail: { status: state, firmwareVersion, lightStatus } }));
  }).listen(0, '127.0.0.1');
  t.after(() => printer.close());
  await once(printer, 'listening');
  const app = dashboard({ origin: `http://127.0.0.1:${printer.address().port}`, serialNumber: 'serial', checkCode: 'secret' })
    .listen(0, '127.0.0.1');
  t.after(() => app.close());
  await once(app, 'listening');
  const url = `http://127.0.0.1:${app.address().port}`;
  const status = async () => (await fetch(`${url}/api/status`)).json();
  const maintenance = (body, origin = url) => fetch(`${url}/api/maintenance`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const page = await fetch(`${url}/manutencao`);
  assert.equal(page.status, 200);
  const maintenancePage = await page.text();
  assert.match(maintenancePage, /Padrões de preparação/);
  assert.doesNotMatch(maintenancePage, /Calibrações da AD5X/);
  assert.match(maintenancePage, /class="workspace-sidebar"/);
  assert.match(maintenancePage, /href="\/manutencao" aria-current="page"/);
  assert.doesNotMatch(maintenancePage, /href="\/mapa-da-mesa"/);
  assert.doesNotMatch(maintenancePage, /href="\/sistema"/);
  assert.equal((await status()).state, 'calibrate_doing');
  assert.equal((await status()).canHome, false);
  assert.equal((await maintenance({ action: 'home', clearArea: true })).status, 409);
  assert.equal(command, undefined);
  state = 'ready';
  firmwareVersion = '1.1.5';
  assert.equal((await maintenance({ action: 'home', clearArea: true })).status, 409);
  assert.equal(command, undefined);
  firmwareVersion = '1.1.6';
  assert.equal((await status()).canHome, true);
  assert.equal((await maintenance({ action: 'home' })).status, 400);
  assert.equal((await maintenance({ action: 'home', clearArea: true }, 'http://example.test')).status, 403);
  assert.equal((await maintenance({ action: 'light', on: true })).status, 200);
  assert.deepEqual(command, { cmd: 'lightControl_cmd', args: { status: 'open' } });
  assert.equal((await status()).light, true);
  assert.equal((await maintenance({ action: 'home', clearArea: true })).status, 200);
  assert.deepEqual(command, { cmd: 'homingCtrl_cmd' });
  assert.equal((await maintenance({ action: 'home', clearArea: true })).status, 409);
});

test('envia o arquivo por multipart sem iniciar a impressão', async (t) => {
  let state = 'ready';
  let upload;
  const printer = createServer(async (req, res) => {
    const body = Buffer.concat(await Array.fromAsync(req));
    if (req.url === '/uploadGcode') upload = { headers: req.headers, body };
    res.end(JSON.stringify({ code: 0, detail: { status: state }, gcodeList: ['ja-enviado.3mf'] }));
  }).listen(0, '127.0.0.1');
  t.after(() => printer.close());
  await once(printer, 'listening');
  const app = dashboard({ origin: `http://127.0.0.1:${printer.address().port}`, serialNumber: 'serie', checkCode: 'teste' })
    .listen(0, '127.0.0.1');
  t.after(() => app.close());
  await once(app, 'listening');
  const url = `http://127.0.0.1:${app.address().port}`;
  const contents = Buffer.from([0, 0x50, 0x4b, 0xff, 0, 0x31]);
  const send = (name, origin = url) => fetch(`${url}/api/files/upload?${new URLSearchParams({ name })}`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/octet-stream' }, body: contents,
  });
  assert.equal((await send('../fora.3mf')).status, 400);
  assert.equal((await send('teste.3mf', 'https://example.test')).status, 403);
  assert.equal((await send('ja-enviado.3mf')).status, 409);
  state = 'printing';
  assert.equal((await send('peça.3mf')).status, 409);
  assert.equal(upload, undefined);
  state = 'ready';
  assert.equal((await send('peça.3mf')).status, 200);
  const boundary = upload.headers['content-type'].split('boundary=')[1];
  assert.equal(upload.headers.serialnumber, 'serie');
  assert.equal(upload.headers.checkcode, 'teste');
  assert.equal(upload.headers.printnow, 'false');
  assert.equal(upload.headers.filesize, String(contents.length));
  assert.equal(upload.headers['content-length'], String(upload.body.length));
  assert.match(upload.body.toString(), /name="gcodeFile"; filename="peça\.3mf"/);
  const delimiter = upload.body.indexOf(Buffer.from('\r\n\r\n')) + 4;
  assert.deepEqual(upload.body.subarray(delimiter, delimiter + contents.length), contents);
  assert.equal(upload.body.subarray(delimiter + contents.length).toString(), `\r\n--${boundary}--\r\n`);
});

test('liga os controles LAN ao painel e disponibiliza a malha mesmo com SSH desligado', async (t) => {
  let state = 'ready';
  let received;
  const printer = createServer(async (req, res) => {
    const body = JSON.parse(Buffer.concat(await Array.fromAsync(req)));
    if (req.url === '/control') received = body.payload;
    res.end(JSON.stringify({ code: 0, detail: { status: state, firmwareVersion: '1.2.1', printFileName: '' } }));
  }).listen(0, '127.0.0.1');
  t.after(() => printer.close());
  await once(printer, 'listening');
  const app = dashboard({ origin: `http://127.0.0.1:${printer.address().port}`, serialNumber: 'serie', checkCode: 'teste' })
    .listen(0, '127.0.0.1');
  t.after(() => app.close());
  await once(app, 'listening');
  const url = `http://127.0.0.1:${app.address().port}`;
  const read = async path => (await fetch(`${url}${path}`)).json();
  const post = (path, body) => fetch(`${url}${path}`, {
    method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await read('/api/tools/ssh/status')).enabled, false);
  assert.deepEqual((await read('/api/tools/mesh')).snapshots, []);
  assert.deepEqual((await read('/api/panel')).toolPages, { mesh: false, ssh: false });
  const points = [[0, 0.20], [-0.1, 0]];
  const content = JSON.stringify({ name: 'Mesa de teste', min: [5, 10], max: [210, 200], points });
  assert.equal((await post('/api/tools/mesh', { action: 'importMesh', content })).status, 200);
  assert.deepEqual((await read('/api/tools/mesh')).snapshots[0].points, points);
  assert.deepEqual((await read('/api/panel')).toolPages, { mesh: true, ssh: false });
  assert.equal((await post('/api/tools/lan', { action: 'level', clearArea: true })).status, 200);
  assert.deepEqual(received, { cmd: 'calibration_cmd', args: { levelingDetection: 'open', vibrationCompensation: 'close' } });
  assert.equal((await read('/api/status')).calibration.phase, 'accepted');
  state = 'calibrate_doing';
  assert.equal((await read('/api/status')).calibration.phase, 'running');
  state = 'ready';
  assert.equal((await read('/api/status')).calibration.phase, 'finished');
});

test('mostra ferramentas configuradas no menu mesmo sem consultar serviços externos', async (t) => {
  for (const { settings, expected } of [
    { settings: { moonrakerUrl: 'http://127.0.0.1:7125' }, expected: { mesh: true, ssh: false } },
    { settings: { origin: 'http://127.0.0.1:8898', sshConfig: { user: 'operator', identityFile: '/keys/printer',
      knownHostsFile: '/keys/known_hosts' } }, expected: { mesh: true, ssh: true } },
  ]) {
    const app = dashboard(settings).listen(0, '127.0.0.1');
    t.after(() => app.close());
    await once(app, 'listening');
    const response = await fetch(`http://127.0.0.1:${app.address().port}/api/panel`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).toolPages, expected);
    const page = await fetch(`http://127.0.0.1:${app.address().port}/controles`);
    const html = await page.text();
    assert.match(html, /href="\/controles" aria-current="page"/);
    assert.match(html, /href="\/mapa-da-mesa"/);
    assert.equal(html.includes('href="/sistema"'), expected.ssh);
  }
});
