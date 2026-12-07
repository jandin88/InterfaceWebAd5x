import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { observeJob, panelStore, planFilament, registerFilamentPlan } from './panel-state.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/manutencao', ['maintenance.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/maintenance.js', ['maintenance.js', 'text/javascript']],
  ['/printer-state.js', ['printer-state.js', 'text/javascript']],
  ['/print-cost.mjs', ['print-cost.mjs', 'text/javascript']],
]);
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const string = value => typeof value === 'string' ? value : '';
const validColor = value => /^#[\da-f]{6}$/i.test(value);
const cancellableStates = new Set(['printing', 'heating', 'pause', 'paused', 'pausing']);
const pausedStates = new Set(['pause', 'paused']);
const readyStates = new Set(['ready', 'idle', 'completed']);
const defaultPreparation = { leveling: true, flow: false };
const defaultFilamentPriceCentsPerKg = 7000;
const defaultEnergy = { watts: 120, centsPerKwh: 100 };
const adjustments = new Map([
  ['speed', ['printerCtl_cmd', 'speed', 50, 500]],
  ['fan', ['printerCtl_cmd', 'coolingFan', 0, 100]],
  ['nozzle', ['temperatureCtl_cmd', 'rightNozzle', 0, 265]],
  ['bed', ['temperatureCtl_cmd', 'platform', 0, 100]],
]);

function listFiles(data) {
  const files = data.gcodeListDetail ?? data.gcodeList;
  if (data.code !== 0 || !Array.isArray(files)) throw new Error('Arquivos indisponíveis');
  return files.map(file => {
    const tools = Array.isArray(file?.gcodeToolDatas) ? file.gcodeToolDatas.map(tool => ({
      id: tool?.toolId, material: string(tool?.materialName), color: string(tool?.materialColor),
      weight: number(tool?.filamentWeight) > 0 ? tool.filamentWeight : null,
    })) : [];
    const validTools = tools.length >= 1 && tools.length <= 4 && tools.length === file?.gcodeToolCnt
      && new Set(tools.map(tool => tool.id)).size === tools.length
      && tools.every(tool => Number.isInteger(tool.id) && tool.id >= 0 && tool.id <= 3 && tool.material && validColor(tool.color));
    const totalWeight = number(file?.totalFilamentWeight);
    const toolWeight = validTools && tools.every(tool => tool.weight !== null)
      ? tools.reduce((sum, tool) => sum + tool.weight, 0) : null;
    return {
      name: typeof file === 'string' ? file : string(file?.gcodeFileName),
      time: number(file?.printingTime), weight: totalWeight > 0 ? totalWeight : number(toolWeight), tools: validTools ? tools : [],
    };
  }).filter(file => file.name);
}

function supportsHoming(firmware) {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)(?:$|[-+._ ])/i.exec(firmware);
  if (!parts) return false;
  const [major, minor, patch] = parts.slice(1).map(Number);
  return major > 1 || (major === 1 && (minor > 1 || (minor === 1 && patch >= 6)));
}

function status(detail) {
  const progress = number(detail.printProgress);
  const { slotInfos: slots, currentSlot } = detail.matlStationInfo ?? {};
  const homeSupported = supportsHoming(string(detail.firmwareVersion));
  return {
    name: string(detail.name), firmware: string(detail.firmwareVersion), state: string(detail.status),
    file: string(detail.printFileName), error: string(detail.errorCode),
    light: detail.lightStatus === 'open' ? true : detail.lightStatus === 'close' ? false : null,
    homeSupported, canHome: homeSupported && readyStates.has(detail.status) && !detail.errorCode,
    canCancel: Boolean(string(detail.printFileName)) && cancellableStates.has(detail.status),
    jobAction: !detail.errorCode && string(detail.printFileName)
      ? detail.status === 'printing' ? 'pause' : pausedStates.has(detail.status) ? 'resume' : null : null,
    progress: progress === null ? null : Math.round(100 * Math.min(1, Math.max(0, progress))),
    elapsed: number(detail.printDuration), remaining: number(detail.estimatedTime),
    layer: number(detail.printLayer), totalLayers: number(detail.targetPrintLayer),
    nozzle: number(detail.rightTemp), nozzleTarget: number(detail.rightTargetTemp),
    bed: number(detail.platTemp), bedTarget: number(detail.platTargetTemp),
    speed: number(detail.printSpeedAdjust) ?? number(detail.currentPrintSpeed), fan: number(detail.coolingFanSpeed),
    activeSlot: Number.isInteger(currentSlot) && currentSlot >= 1 && currentSlot <= 4 ? currentSlot - 1 : null,
    slots: Array.isArray(slots) ? slots.filter(slot => Number.isInteger(slot?.slotId) && slot.slotId >= 1 && slot.slotId <= 4).map(slot => ({
      id: slot.slotId - 1, loaded: typeof slot.hasFilament === 'boolean' ? slot.hasFilament : null,
      material: string(slot.materialName), color: string(slot.materialColor),
    })) : [],
  };
}

export function dashboard({ origin, serialNumber, checkCode, stateFile, pollMs = 5000 }) {
  const pending = new Map();
  const store = panelStore(stateFile);
  let starting = false;
  let startingQueueId;
  let controllingJob = false;
  let lastStart = -Infinity;
  let homing = false;
  let lastHome = -Infinity;
  const homePending = () => homing || Date.now() - lastHome < 5000;
  const printPending = () => starting || Date.now() - lastStart < 10000;
  let historyUnavailable = false;
  function printerRequest(path, fields, timeout = 4500) {
    return fetch(new URL(path, origin), {
      ...(fields ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serialNumber, checkCode, ...fields }),
      } : {}),
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
  }

  async function control(cmd, args) {
    const response = await printerRequest('/control', { payload: { cmd, args } });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('HTTP da impressora');
    }
    const result = await response.json();
    if (typeof result?.code !== 'number') throw new Error('Resposta inválida');
    return result.code;
  }

  function query(path) {
    if (!pending.has(path)) {
      pending.set(path, (async () => {
        const thumbnail = path === '/getThum';
        const response = await printerRequest(path, thumbnail ? null : {});
        if (thumbnail) {
          if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'image/bmp') {
            await response.body?.cancel();
            return null;
          }
          const image = Buffer.from(await response.arrayBuffer());
          return image.length >= 54 && image.toString('ascii', 0, 2) === 'BM' ? image : null;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('HTTP da impressora');
        }
        const data = await response.json();
        if (path === '/detail' && data?.code === 0 && typeof data.detail?.status === 'string') {
          try {
            await store.update(state => observeJob(state, status(data.detail)));
            historyUnavailable = false;
          } catch {
            if (!historyUnavailable) console.error('Não foi possível salvar o histórico do painel AD5X.');
            historyUnavailable = true;
          }
        }
        return data;
      })().finally(() => pending.delete(path)));
    }
    return pending.get(path);
  }

  async function diagnose() {
    const skipped = { status: 'skipped', message: 'Não testada.' };
    const target = URL.parse(origin ?? '');
    let configurationError;
    if (!origin) {
      configurationError = 'Preencha AD5X_HOST com o IP da impressora.';
    } else if (!target || !['http:', 'https:'].includes(target.protocol) || target.username || target.password
      || target.pathname !== '/' || target.search || target.hash) {
      configurationError = 'O endereço da impressora está em formato inválido. Confira AD5X_HOST.';
    } else if (!serialNumber || !checkCode) {
      configurationError = 'Preencha AD5X_SERIAL e AD5X_CHECK_CODE no .env.';
    }
    const checks = [
      { name: 'Configuração', status: configurationError ? 'error' : 'ok', message: configurationError ?? 'Endereço e credenciais preenchidos.' },
      { name: 'Rede local', ...skipped },
      { name: 'Resposta da AD5X', ...skipped },
    ];
    if (configurationError) return checks;
    const [, network, printer] = checks;

    let response;
    try {
      response = await printerRequest('/detail', {});
      Object.assign(network, { status: 'ok', message: `O servidor recebeu uma resposta HTTP na porta ${target.port || (target.protocol === 'https:' ? '443' : '80')}.` });
    } catch (error) {
      const code = error.cause?.code;
      const reason = error.name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT'
        ? 'A conexão excedeu o tempo limite.'
        : code === 'ECONNREFUSED' ? 'A impressora recusou a conexão.'
        : code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? 'O endereço configurado não foi encontrado na rede.'
        : 'O servidor não conseguiu acessar a impressora.';
      Object.assign(network, { status: 'error', message: `${reason} Confira o IP atual e o modo LAN na AD5X.` });
      return checks;
    }

    printer.status = 'error';
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      printer.message = `O endereço retornou HTTP ${response.status} para a consulta de status.`;
      return checks;
    }
    const data = await response.json().catch(() => null);
    if (data?.code === 0 && typeof data.detail?.status === 'string') {
      printer.status = 'ok';
      printer.message = 'A AD5X aceitou as credenciais e enviou o estado da impressora.';
    } else if (data?.code === 1) {
      printer.message = 'A AD5X rejeitou as credenciais. Confira o número de série e o código LAN.';
    } else if (data?.code === -2) {
      printer.message = 'O modo LAN está desativado na AD5X.';
    } else {
      printer.message = 'O endereço respondeu, mas não enviou um estado válido da AD5X.';
    }
    return checks;
  }

  async function handleCommand(req, send, command) {
    if (!origin) return send(503, { error: 'Preencha AD5X_HOST com o IP da impressora.' });
    if (!serialNumber || !checkCode) return send(503, { error: 'Configure as credenciais da impressora.' });
    const { origin: requestOrigin, host, 'sec-fetch-site': fetchSite } = req.headers;
    if (!host || (requestOrigin !== `http://${host}` && requestOrigin !== `https://${host}`)
      || (fetchSite && fetchSite !== 'same-origin')) {
      return send(403, { error: 'Abra o painel para enviar o comando.' });
    }
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return send(415, { error: 'Envie a seleção em JSON.' });
    }
    let body = '';
    let selection;
    try {
      req.setEncoding('utf8');
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        body += chunk;
        if (body.length > 4096) {
          req.resume();
          return send(413, { error: 'Seleção muito grande.' });
        }
      }
      selection = JSON.parse(body);
    } catch {
      return send(400, { error: 'Seleção inválida.' });
    }
    if (!selection || typeof selection !== 'object' || Array.isArray(selection)) return send(400, { error: 'Seleção inválida.' });
    try {
      return await command(selection, send);
    } catch {
      return send(500, { error: 'Não foi possível acessar os dados salvos do painel.' });
    }
  }

  async function adjustPrint({ setting, value }, send) {
    const adjustment = adjustments.get(setting);
    if (!adjustment) return send(400, { error: 'Ajuste desconhecido.' });
    const [cmd, field, min, max] = adjustment;
    if (!Number.isInteger(value) || value < min || value > max) return send(400, { error: `Informe um valor inteiro de ${min} a ${max}.` });
    let sent = false;
    try {
      const detail = await query('/detail');
      if (detail.code !== 0 || typeof detail.detail?.status !== 'string') throw new Error('Status indisponível');
      if (detail.detail.status !== 'printing' || detail.detail.errorCode) {
        return send(409, { error: 'O ajuste está disponível durante uma impressão sem erro ativo.' });
      }
      sent = true;
      const code = await control(cmd, { [field]: value });
      if (code !== 0) return send(409, { error: `A AD5X recusou o ajuste (código ${code}).` });
      return send(200, { ok: true });
    } catch {
      return send(502, { error: sent ? 'Ajuste sem confirmação. Confira o valor na impressora.' : 'Não foi possível consultar o estado da impressora.' });
    }
  }

  async function jobCommand({ fileName, action }, send, cancelling = false) {
    if (!cancelling && !['pause', 'resume'].includes(action)) return send(400, { error: 'Comando de impressão desconhecido.' });
    if (typeof fileName !== 'string' || !fileName) return send(400, { error: 'Informe o arquivo em impressão.' });
    if (controllingJob) return send(409, { error: 'Já há um comando de impressão em andamento.' });
    controllingJob = true;
    let sent = false;
    try {
      const data = await query('/detail');
      if (data.code !== 0 || typeof data.detail?.status !== 'string') throw new Error('Status indisponível');
      const current = status(data.detail);
      if (current.file !== fileName || (cancelling ? !current.canCancel : current.jobAction !== action)) {
        return send(409, { error: 'O estado da impressão mudou. Confira o painel antes de tentar novamente.' });
      }
      sent = true;
      const code = await control('jobCtl_cmd', { jobID: '', action: cancelling ? 'cancel' : action === 'resume' ? 'continue' : 'pause' });
      if (code !== 0) return send(409, { error: `A AD5X recusou o comando (código ${code}).` });
      if (cancelling) await store.update(state => {
        if (state.active?.file === fileName) state.active.cancelRequestedAt = Date.now();
      }).catch(() => {});
      return send(200, { ok: true });
    } catch {
      return send(502, { error: sent ? 'Comando sem confirmação. Confira a tela da AD5X.' : 'Não foi possível consultar a impressão atual.' });
    } finally {
      controllingJob = false;
    }
  }

  async function changeQueue({ action, id, fileName }, send) {
    if (!['add', 'remove', 'up', 'down'].includes(action)) return send(400, { error: 'Ação da fila desconhecida.' });
    if (action === 'add') {
      if (typeof fileName !== 'string' || !fileName) return send(400, { error: 'Informe o arquivo da impressora.' });
      const files = await query('/gcodeList').then(listFiles).catch(() => null);
      if (!files) return send(502, { error: 'Não foi possível consultar os arquivos da AD5X.' });
      if (!files.some(file => file.name === fileName && file.tools.length)) {
        return send(404, { error: 'Arquivo com dados de filamento não encontrado na impressora.' });
      }
    } else if (typeof id !== 'string') {
      return send(400, { error: 'Informe um item da fila.' });
    }
    const result = await store.update(({ queue }) => {
      if (action === 'add') {
        if (queue.some(item => item.fileName === fileName)) return [409, { error: 'Esse arquivo já está na fila.' }];
        if (queue.length >= 100) return [409, { error: 'A fila está cheia.' }];
        queue.push({ id: randomUUID(), fileName, addedAt: Date.now() });
      } else {
        if (id === startingQueueId) return [409, { error: 'Esse item está sendo enviado à impressora.' }];
        const index = queue.findIndex(item => item.id === id);
        if (index < 0) return [404, { error: 'Esse item já saiu da fila.' }];
        if (action === 'remove') queue.splice(index, 1);
        else {
          const target = index + (action === 'up' ? -1 : 1);
          if (target >= 0 && target < queue.length) [queue[target], queue[index]] = [queue[index], queue[target]];
        }
      }
      return [200, { queue }];
    });
    return send(...result);
  }

  async function changeStock({ slotId, grams, material, color }, send) {
    if (!Number.isInteger(slotId) || slotId < 1 || slotId > 4 || (grams !== null && (!Number.isFinite(grams) || grams < 0 || grams > 30000))) {
      return send(400, { error: 'Informe um canal IFS e o peso restante entre 0 e 30.000 g.' });
    }
    if (grams !== null) {
      const reading = await query('/detail').catch(() => null);
      if (reading?.code !== 0 || !reading.detail) return send(502, { error: 'Não foi possível consultar os canais da AD5X.' });
      const slot = status(reading.detail).slots.find(item => item.id + 1 === slotId);
      if (!slot?.loaded || !slot.material || !validColor(slot.color) || slot.color !== color || slot.material !== material) {
        return send(409, { error: 'O filamento do canal mudou ou está sem identificação. Confira a leitura do IFS.' });
      }
    }
    const stock = await store.update(data => {
      if (grams === null) delete data.stock[slotId];
      else data.stock[slotId] = { grams, material, color, updatedAt: Date.now(), revision: randomUUID() };
      return data.stock;
    });
    return send(200, { stock });
  }

  async function maintenance({ action, on, clearArea, leveling, flow, centsPerKg, watts, centsPerKwh }, send) {
    if (action === 'preparation') {
      if (typeof leveling !== 'boolean' || typeof flow !== 'boolean') {
        return send(400, { error: 'Informe as duas preferências de preparação.' });
      }
      const preparation = await store.update(state => state.preparation = { leveling, flow });
      return send(200, { preparation });
    }
    if (action === 'filament-price') {
      if (!Number.isSafeInteger(centsPerKg) || centsPerKg < 0) {
        return send(400, { error: 'Informe um preço em reais por quilo com até duas casas decimais.' });
      }
      await store.update(state => { state.filamentPriceCentsPerKg = centsPerKg; });
      return send(200, { filamentPriceCentsPerKg: centsPerKg });
    }
    if (action === 'energy') {
      if (!Number.isSafeInteger(watts) || watts <= 0 || !Number.isSafeInteger(centsPerKwh) || centsPerKwh < 0) {
        return send(400, { error: 'Informe a potência em watts inteiros e uma tarifa válida por kWh.' });
      }
      const energy = await store.update(state => state.energy = { watts, centsPerKwh });
      return send(200, { energy });
    }
    if (action !== 'home' && action !== 'light') return send(400, { error: 'Comando de manutenção desconhecido.' });
    const moving = action === 'home';
    if (moving && clearArea !== true) return send(400, { error: 'Confirme que a mesa e a área de movimento estão livres.' });
    if (!moving && typeof on !== 'boolean') return send(400, { error: 'Informe se deseja ligar ou desligar a luz.' });
    if (moving && (homePending() || printPending())) return send(409, { error: 'Aguarde a operação em andamento na AD5X.' });
    if (moving) homing = true;
    let sent = false;
    try {
      const reading = await query('/detail');
      if (reading?.code !== 0 || typeof reading.detail?.status !== 'string') throw new Error('Status indisponível');
      const printer = status(reading.detail);
      if (moving && !printer.homeSupported) return send(409, { error: 'O retorno pela rede requer firmware AD5X 1.1.6 ou posterior.' });
      if (moving && !printer.canHome) return send(409, { error: 'A AD5X precisa estar pronta e sem erro para mover os eixos.' });
      if (!moving && printer.light === null) return send(409, { error: 'A AD5X não informou o estado da luz.' });
      if (!moving && printer.light === on) return send(200, { ok: true });

      if (moving) lastHome = Date.now();
      sent = true;
      const code = moving ? await control('homingCtrl_cmd') : await control('lightControl_cmd', { status: on ? 'open' : 'close' });
      if (code !== 0) {
        if (moving) lastHome = -Infinity;
        return send(409, { error: `A AD5X recusou o comando (código ${code}).` });
      }
      return send(200, { ok: true });
    } catch {
      return send(502, { error: sent ? 'Comando sem confirmação. Confira a tela da AD5X.' : 'Não foi possível consultar a impressora.' });
    } finally {
      if (moving) homing = false;
    }
  }

  async function startPrint(selection, send) {
    if (printPending() || homePending()) return send(409, { error: 'Aguarde a operação em andamento na AD5X.' });
    const { fileName, mappings, leveling = true, flow = false, queueId } = selection;
    if (typeof leveling !== 'boolean' || typeof flow !== 'boolean') return send(400, { error: 'Selecione as opções de preparação.' });
    if (typeof fileName !== 'string' || !Array.isArray(mappings) || mappings.length < 1 || mappings.length > 4) {
      return send(400, { error: 'Selecione o arquivo e os canais IFS.' });
    }

    starting = true;
    startingQueueId = typeof queueId === 'string' ? queueId : undefined;
    let sent = false;
    try {
      if (queueId !== undefined) {
        const { queue } = await store.read();
        if (!queue.some(item => item.id === queueId && item.fileName === fileName)) {
          return send(409, { error: 'Esse arquivo já saiu da fila. Atualize o painel.' });
        }
      }
      const [detail, files] = await Promise.all([query('/detail'), query('/gcodeList')]);
      if (detail.code !== 0 || typeof detail.detail?.status !== 'string') throw new Error('Status indisponível');
      const printer = status(detail.detail);
      if (!readyStates.has(printer.state) || printer.error) {
        return send(409, { error: 'Aguarde a impressora ficar pronta para iniciar.' });
      }
      const file = listFiles(files).find(item => item.name === fileName);
      if (!file) return send(404, { error: 'Arquivo não encontrado na lista da impressora.' });
      const materialMappings = file.tools.map(tool => {
        const entry = mappings.find(mapping => mapping?.toolId === tool.id);
        const slot = printer.slots.find(item => item.id + 1 === entry?.slotId);
        if (!slot?.loaded || slot.material.toUpperCase() !== tool.material.toUpperCase() || !validColor(slot.color)
          || (entry.slotColor !== undefined && entry.slotColor !== slot.color)) return null;
        return { toolId: tool.id, slotId: slot.id + 1, materialName: tool.material, toolMaterialColor: tool.color, slotMaterialColor: slot.color };
      });
      if (!materialMappings.length || materialMappings.length !== mappings.length || materialMappings.includes(null)
        || new Set(materialMappings.map(mapping => mapping.slotId)).size !== materialMappings.length) {
        return send(409, { error: 'Confira se os canais selecionados continuam carregados com a cor e o material exibidos, sem repetir canais.' });
      }

      const snapshot = await store.read().catch(() => null);
      const filamentPlan = snapshot && planFilament(snapshot.stock, file, materialMappings, printer.slots);
      const requestedAt = Date.now();
      lastStart = requestedAt;
      sent = true;
      const response = await printerRequest('/printGcode', {
        fileName, levelingBeforePrint: leveling, flowCalibration: flow, firstLayerInspection: false, timeLapseVideo: false,
        useMatlStation: true, gcodeToolCnt: materialMappings.length, materialMappings,
      }, 10000);
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('HTTP da impressora');
      }
      const result = await response.json();
      if (typeof result.code !== 'number') throw new Error('Resposta inválida');
      if (result.code !== 0) {
        lastStart = -Infinity;
        return send(409, { error: `A AD5X recusou o início (código ${result.code}). Confira a tela da impressora.` });
      }
      try {
        if (!filamentPlan) throw new Error('Estoque indisponível');
        await store.update(state => {
          registerFilamentPlan(state, fileName, filamentPlan, requestedAt);
          if (queueId !== undefined) state.queue = state.queue.filter(item => item.id !== queueId);
        });
      } catch {
        const warning = queueId === undefined
          ? 'A AD5X aceitou a impressão. O estoque precisa ser conferido porque o consumo não pôde ser registrado.'
          : 'A AD5X aceitou a impressão. Confira a fila e o estoque porque a atualização falhou.';
        return send(200, { ok: true, warning });
      }
      return send(200, { ok: true });
    } catch {
      return send(502, { error: sent
        ? 'Início sem confirmação. Confira a tela da impressora antes de tentar novamente.'
        : 'Não foi possível verificar os arquivos e os canais da AD5X.' });
    } finally {
      starting = false;
      startingQueueId = undefined;
    }
  }

  const commands = new Map([
    ['/api/print', startPrint], ['/api/adjust', adjustPrint], ['/api/job', jobCommand],
    ['/api/cancel', (selection, send) => jobCommand(selection, send, true)],
    ['/api/queue', changeQueue], ['/api/stock', changeStock], ['/api/maintenance', maintenance],
  ]);
  const app = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    const send = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    const path = req.url.split('?')[0];
    const command = commands.get(path);
    const method = command ? 'POST' : 'GET';
    if (req.method !== method) {
      res.setHeader('Allow', method);
      return send(405, { error: 'Método não permitido.' });
    }
    if (command) return handleCommand(req, send, command);
    if (path === '/healthz') return send(200, { ok: true });
    if (path === '/api/diagnostics') return send(200, await diagnose());
    if (path === '/api/panel') {
      try {
        const { queue, stock, history, active, preparation = defaultPreparation,
          filamentPriceCentsPerKg = defaultFilamentPriceCentsPerKg, energy = defaultEnergy } = await store.read();
        const jobs = active ? [{ ...active, filamentPlan: undefined }, ...history] : history;
        return send(200, { queue, stock, history: jobs, preparation, filamentPriceCentsPerKg, energy });
      } catch {
        return send(500, { error: 'Não foi possível acessar os dados salvos do painel.' });
      }
    }
    const asset = assets.get(path);
    if (asset) {
      try {
        const data = await readFile(new URL(`./public/${asset[0]}`, import.meta.url));
        res.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8` });
        return res.end(data);
      } catch {
        return send(500, { error: 'Arquivo do painel indisponível.' });
      }
    }
    const readingStatus = path === '/api/status';
    const readingThumbnail = path === '/api/thumbnail';
    const readingFileThumbnail = path === '/api/file-thumbnail';
    if (!readingStatus && !readingThumbnail && !readingFileThumbnail && path !== '/api/files') return send(404, { error: 'Rota não encontrada.' });
    if (!origin) return send(503, { error: 'Preencha AD5X_HOST com o IP da impressora.' });
    if (!serialNumber || !checkCode) return send(503, { error: 'Preencha AD5X_SERIAL e AD5X_CHECK_CODE no arquivo .env.' });
    try {
      if (readingFileThumbnail) {
        const fileName = new URLSearchParams(req.url.slice(path.length)).get('name');
        if (!fileName || /[\\/\u0000-\u001f]/.test(fileName)) return send(400, { error: 'Nome de arquivo inválido.' });
        const response = await printerRequest('/gcodeThumb', { fileName });
        if (!response.ok) {
          await response.body?.cancel();
          return res.writeHead(204).end();
        }
        const { code, imageData } = await response.json();
        if (code !== 0 || typeof imageData !== 'string') return res.writeHead(204).end();
        const image = Buffer.from(imageData.replace(/^data:image\/[\w.+-]+;base64,/i, ''), 'base64');
        const signature = image.subarray(0, 8).toString('hex');
        const type = signature === '89504e470d0a1a0a' ? 'image/png'
          : signature.startsWith('ffd8ff') ? 'image/jpeg'
          : signature.startsWith('424d') && image.length >= 54 ? 'image/bmp' : null;
        if (!type) return res.writeHead(204).end();
        return res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=60' }).end(image);
      }
      if (readingThumbnail) {
        const image = await query('/getThum');
        if (!image) return res.writeHead(204).end();
        return res.writeHead(200, { 'Content-Type': 'image/bmp' }).end(image);
      }
      const data = await query(readingStatus ? '/detail' : '/gcodeList');
      if (data.code === 1) return send(502, { error: 'A impressora rejeitou as credenciais. Confira o número de série e o código LAN.' });
      if (data.code !== 0) throw new Error('Resposta inválida');
      if (readingStatus) {
        if (typeof data.detail?.status !== 'string') throw new Error('Status indisponível');
        const printer = status(data.detail);
        return send(200, { ...printer, canHome: printer.canHome && !homePending() && !printPending() });
      }
      return send(200, listFiles(data));
    } catch {
      return send(502, { error: 'Sem resposta válida da AD5X. Confira o IP, o modo LAN e a porta 8898.' });
    }
  });
  if (stateFile && origin && serialNumber && checkCode) {
    let timer;
    let monitoring;
    app.on('listening', () => {
      monitoring = true;
      const poll = async () => {
        await query('/detail').catch(() => {});
        if (monitoring) timer = setTimeout(poll, pollMs).unref();
      };
      poll();
    });
    app.on('close', () => {
      monitoring = false;
      clearTimeout(timer);
    });
  }
  return app;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { AD5X_HOST, AD5X_SERIAL, AD5X_CHECK_CODE, PANEL_DATA_DIR = 'data' } = process.env;
  const host = AD5X_HOST?.trim();
  const printerKey = createHash('sha256').update(AD5X_SERIAL || 'default').digest('hex').slice(0, 16);
  dashboard({ origin: host ? `http://${host}:8898` : undefined, serialNumber: AD5X_SERIAL, checkCode: AD5X_CHECK_CODE,
    stateFile: join(PANEL_DATA_DIR, `${printerKey}.json`) })
    .listen(8080, '0.0.0.0', () => console.log('Painel AD5X ouvindo na porta 8080.'));
}
