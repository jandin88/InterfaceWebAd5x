import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const idleStates = new Set(['ready', 'idle']);
const plateStates = new Set(['completed', 'cancel', 'cancelled']);
const actions = new Set(['level', 'vibration', 'clear-plate', 'ifs-config', 'ifs-load', 'ifs-unload', 'jog', 'extrude', 'set-temperature', 'z-trim', 'shutdown']);
const axes = ['x', 'y', 'z'];
const jogSteps = { x: [1, 5], y: [1, 5], z: [0.1, 1] };
const heaters = new Map([['nozzle', { field: 'rightNozzle', max: 265 }], ['bed', { field: 'platform', max: 100 }]]);
const extrusionMinimum = 180;
const zLimit = 0.5;
const finite = value => Number.isFinite(value) ? value : null;
const integer = value => Number.isInteger(value) ? value : null;
const enabled = value => value === 1 || value === true;
const validSlot = value => Number.isInteger(value) && value >= 1 && value <= 4;
const tag = value => value ? 'open' : 'close';

class ControlError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// The documented TCP status reports readiness and position, but has no homed flag.
// Keep movement in the HTTP API and use this read-only TCP session for verification.
function readTcpPosition(host, port) {
  return new Promise((resolve, reject) => {
    const commands = ['M601 S1', 'M119', 'M114', 'M602'];
    const socket = createConnection({ host, port });
    socket.setNoDelay(true);
    let index = 0;
    let buffer = '';
    let position;
    let ready = false;
    let settled = false;

    const timeout = setTimeout(() => finish(new Error('Tempo limite TCP')), 1500);
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      if (error) reject(error);
      else resolve({ position, ready });
    }
    const write = () => socket.write(`~${commands[index]}\r\n`);
    socket.once('connect', write);
    socket.on('error', finish);
    socket.on('close', () => finish(new Error('Conexão TCP encerrada')));
    socket.on('data', data => {
      buffer += data.toString('ascii');
      if (buffer.length > 4096 || /(?:^|\n)(?:error\s*:|control failed\b)/im.test(buffer)) {
        return finish(new Error('Resposta TCP inválida'));
      }
      const end = /(?:^|\r?\n)(?:ack:\s*)?ok\r?\n/i.exec(buffer);
      if (!end) return;
      const response = buffer.slice(0, end.index);
      buffer = buffer.slice(end.index + end[0].length);
      const command = commands[index].split(' ')[0];
      if (!response.startsWith(`CMD ${command} Received.`)) return finish(new Error('Comando TCP sem confirmação'));
      if (command === 'M601' && !/\bControl Success\b/i.test(response)) return finish(new Error('Controle TCP indisponível'));
      if (command === 'M119') {
        ready = /^MachineStatus:\s*READY[\t ]*\r?$/im.test(response) && /^MoveMode:\s*READY[\t ]*\r?$/im.test(response);
      }
      if (command === 'M114') {
        const match = /^X:\s*(-?\d+(?:\.\d+)?)\s+Y:\s*(-?\d+(?:\.\d+)?)\s+Z:\s*(-?\d+(?:\.\d+)?)(?=\s|$)/im.exec(response);
        if (match) position = { x: Number(match[1]), y: Number(match[2]), z: Number(match[3]) };
      }
      index++;
      if (index < commands.length) return write();
      finish(position ? undefined : new Error('Posição TCP indisponível'));
    });
  });
}

function stationReading(detail) {
  const i = detail.matlStationInfo;
  return {
    action: integer(i?.stateAction), step: integer(i?.stateStep),
    current: validSlot(i?.currentSlot) ? i.currentSlot : null,
    target: validSlot(i?.currentLoadSlot) ? i.currentLoadSlot : null,
    slots: Array.isArray(i?.slotInfos) ? i.slotInfos.filter(slot => validSlot(slot?.slotId)) : [],
  };
}

function availability({ printer, detail }, station, { printerHost, allowShutdown }) {
  const stationIdle = station.action === null || station.action === 0;
  const idle = idleStates.has(printer.state) && !printer.error && stationIdle;
  const printing = printer.state === 'printing' && Boolean(printer.file) && !printer.error;
  const hot = finite(printer.nozzle) !== null && printer.nozzle >= extrusionMinimum;
  const zOffset = finite(detail.zAxisCompensation);
  const shutdown = allowShutdown && ['open', 'close'].includes(detail.autoShutdown) && Number.isInteger(detail.autoShutdownTime)
    ? { enabled: detail.autoShutdown === 'open', minutes: detail.autoShutdownTime } : null;
  return {
    idle, hot, zOffset, shutdown,
    actions: {
      level: idle,
      vibration: idle,
      'clear-plate': plateStates.has(printer.state) && !printer.error && stationIdle,
      'ifs-config': idle && station.action === 0 && station.slots.length > 0,
      'ifs-load': idle && station.action === 0 && station.slots.some(slot => slot.hasFilament === true),
      'ifs-unload': idle && station.action === 0 && hot && station.slots.some(slot => slot.slotId === station.current && slot.hasFilament === true),
      jog: idle && Boolean(printerHost) && printer.homeSupported && enabled(detail.moveCtrl),
      extrude: idle && hot && printer.homeSupported && enabled(detail.extrudeCtrl),
      'set-temperature': idle,
      'z-trim': printing && zOffset !== null,
      shutdown: shutdown !== null && (idle || printing),
    },
  };
}

function requireInput(selection) {
  const { action, axis, delta, slot, material, color, clearArea, hotArea, homed, heater, value, enabled: shutdownEnabled, minutes } = selection;
  if (!actions.has(action)) throw new ControlError(400, 'Controle LAN desconhecido.');
  if (['level', 'vibration', 'clear-plate', 'ifs-load', 'ifs-unload', 'jog', 'extrude', 'z-trim'].includes(action) && clearArea !== true) {
    throw new ControlError(400, 'Confirme que a área da operação está livre.');
  }
  if (['ifs-load', 'ifs-unload', 'extrude'].includes(action) && hotArea !== true) {
    throw new ControlError(400, 'Confirme que pode acompanhar a operação no bico.');
  }
  if (['ifs-load', 'ifs-unload', 'ifs-config'].includes(action) && !validSlot(slot)) {
    throw new ControlError(400, 'Selecione um slot IFS de 1 a 4.');
  }
  if (action === 'ifs-config' && (typeof material !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._+/-]{0,29}$/u.test(material.trim())
    || typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color))) {
    throw new ControlError(400, 'Informe um material válido e uma cor hexadecimal com seis dígitos.');
  }
  if (action === 'jog' && (homed !== true || !axes.includes(axis) || !Number.isFinite(delta) || !jogSteps[axis].includes(Math.abs(delta)))) {
    throw new ControlError(400, 'Confirme a referência dos eixos e selecione um passo válido.');
  }
  if (action === 'extrude' && ![-10, -5, 5, 10].includes(delta)) throw new ControlError(400, 'Selecione um passo de 5 ou 10 mm.');
  if (action === 'set-temperature') {
    const limits = heaters.get(heater);
    if (!limits || !Number.isInteger(value) || value < 0 || value > limits.max) {
      throw new ControlError(400, 'Informe uma temperatura válida de 0 a 265 °C para o bico ou de 0 a 100 °C para a mesa.');
    }
    if (value > 0 && clearArea !== true) throw new ControlError(400, 'Confirme que a área está livre antes de aquecer.');
  }
  if (action === 'z-trim' && ![-0.05, -0.01, 0.01, 0.05].includes(delta)) throw new ControlError(400, 'Use passos de 0,01 ou 0,05 mm para o ajuste de Z.');
  if (action === 'shutdown' && (typeof shutdownEnabled !== 'boolean' || (shutdownEnabled && (!Number.isInteger(minutes) || minutes < 1 || minutes > 120)))) {
    throw new ControlError(400, 'Escolha um tempo de 1 a 120 minutos.');
  }
}

function controlDetails(selection, capability, station) {
  const { action, slot, delta, material, color, enabled: shutdownEnabled, minutes } = selection;
  if (!capability.actions[action]) {
    const reasons = {
      'clear-plate': 'A confirmação está disponível após uma impressão concluída ou cancelada, sem erro ativo.',
      'ifs-unload': `O IFS precisa estar livre e o bico precisa estar a pelo menos ${extrusionMinimum} °C para descarregar o slot ativo.`,
      jog: 'A AD5X precisa estar ociosa e informar suporte a movimento manual.',
      extrude: `A AD5X precisa estar ociosa, oferecer extrusão manual e medir pelo menos ${extrusionMinimum} °C no bico.`,
      'z-trim': 'O ajuste requer uma impressão em andamento sem erro e uma leitura do deslocamento Z.',
      shutdown: 'O temporizador de desligamento está indisponível para a configuração atual.',
    };
    throw new ControlError(409, reasons[action] ?? 'A AD5X e o IFS precisam estar livres e sem erro para esta operação.');
  }
  if (['ifs-config', 'ifs-load', 'ifs-unload'].includes(action)) {
    const selected = station.slots.find(entry => entry.slotId === slot);
    if (!selected) throw new ControlError(409, 'A AD5X não informou este slot do IFS.');
    if (action !== 'ifs-config' && selected.hasFilament !== true) throw new ControlError(409, 'O slot selecionado precisa ter filamento detectado.');
    if (action === 'ifs-unload' && station.current !== slot) throw new ControlError(409, 'Selecione o slot ativo para descarregar.');
  }
  switch (action) {
    case 'level':
    case 'vibration': return ['calibration_cmd', { levelingDetection: tag(action === 'level'), vibrationCompensation: tag(action === 'vibration') }];
    case 'clear-plate': return ['stateCtrl_cmd', { action: 'setClearPlatform' }];
    case 'ifs-config': return ['msConfig_cmd', { slot, mt: material.trim(), rgb: color.slice(1).toUpperCase() }];
    case 'ifs-load':
    case 'ifs-unload': return ['ms_cmd', { slot, action: action === 'ifs-load' ? 0 : 1 }];
    case 'jog': return ['moveCtrl_cmd', { axis: selection.axis, delta }];
    case 'extrude': return ['extrudeCtrl_cmd', { axis: 'e', delta }];
    case 'set-temperature': return ['temperatureCtl_cmd', { [heaters.get(selection.heater).field]: selection.value }];
    case 'shutdown': return ['delayClose_cmd', { automaticShutdown: tag(shutdownEnabled), shutdownAfterTime: shutdownEnabled ? minutes : capability.shutdown.minutes }];
    case 'z-trim': {
      const zAxisCompensation = Number((capability.zOffset + delta).toFixed(3));
      if (Math.abs(zAxisCompensation) > zLimit && Math.abs(zAxisCompensation) >= Math.abs(capability.zOffset)) {
        throw new ControlError(409, 'O alcance do painel é de −0,50 a +0,50 mm. Use um passo em direção a zero.');
      }
      return ['printerCtl_cmd', { zAxisCompensation }];
    }
  }
}

export function createLanTools({ readPrinter, control, printerHost, canBegin, allowShutdown = false, tcpPort = 8899 }) {
  let inFlight = false;
  let activity = null;
  let watch = null;
  let timer;
  const busy = () => inFlight || watch !== null;
  const snapshot = () => ({ activity: activity && { ...activity } });
  const available = (reading, station) => availability(reading, station, { printerHost, allowShutdown });

  function endWatch(phase) {
    activity.phase = phase;
    watch = null;
    clearTimeout(timer);
  }

  function observe({ printer, detail }, station = stationReading(detail)) {
    if (!watch) return;
    if (printer.error || printer.state === 'error') return endWatch('error');
    if (watch.calibration && printer.file && printer.file !== watch.file) return endWatch('unconfirmed');
    const reportedCalibration = printer.state === 'calibrate_doing'
      || (printer.state === 'busy' && (station.action === 0 || station.action === null));
    const active = watch.calibration ? reportedCalibration
      : station.action === watch.stationAction && station.target === activity.slot;
    if (active && activity.phase !== 'running') {
      activity.phase = 'running';
      watch.until = Date.now() + 15 * 60_000;
    }
    if (!watch.calibration && active && station.step === 6) watch.completedStep = true;
    if (activity.phase === 'running' && idleStates.has(printer.state) && (watch.calibration || station.action === 0)) {
      const finished = watch.calibration || watch.completedStep;
      return endWatch(finished ? 'finished' : 'unconfirmed');
    }
    if (Date.now() >= watch.until) endWatch('unconfirmed');
  }

  function poll() {
    if (!watch) return;
    timer = setTimeout(async () => {
      const pending = watch;
      if (!pending) return;
      try {
        const reading = await readPrinter();
        if (watch === pending) observe(reading, stationReading(reading.detail));
      } catch {
        if (watch === pending && Date.now() >= pending.until) endWatch('unconfirmed');
      }
      if (watch === pending) poll();
    }, 1200);
    timer.unref();
  }

  function startWatch(action, slot, phase, file) {
    if (!['level', 'vibration', 'ifs-load', 'ifs-unload'].includes(action)) return;
    const calibration = action === 'level' || action === 'vibration';
    activity = { kind: action, phase, ...(calibration ? {} : { slot }) };
    watch = { calibration, file, stationAction: action === 'ifs-load' ? 1 : 2, until: Date.now() + 15_000 };
    poll();
  }

  async function status() {
    const pending = watch;
    const reading = await readPrinter();
    const { printer, detail } = reading;
    const station = stationReading(detail);
    if (watch === pending) observe(reading, station);
    const capability = available(reading, station);
    return {
      name: printer.name, firmware: printer.firmware, state: printer.state, file: printer.file, error: printer.error,
      nozzle: printer.nozzle, bed: printer.bed, nozzleTarget: printer.nozzleTarget, bedTarget: printer.bedTarget, busy: busy() || !canBegin(),
      hot: capability.hot, minimumNozzle: extrusionMinimum, actions: capability.actions,
      station: { action: station.action, step: station.step, activeSlot: station.current, targetSlot: station.target },
      slots: station.slots.map(slot => ({
        id: slot.slotId, loaded: typeof slot.hasFilament === 'boolean' ? slot.hasFilament : null,
        material: typeof slot.materialName === 'string' ? slot.materialName : '',
        color: typeof slot.materialColor === 'string' && /^#?[\da-f]{6}$/i.test(slot.materialColor)
          ? `#${slot.materialColor.replace(/^#/, '').toUpperCase()}` : '',
      })),
      shutdown: capability.shutdown, zOffset: capability.zOffset, ...snapshot(),
    };
  }

  async function command(selection, send) {
    let submitted = false;
    let started = false;
    let startingFile;
    const { action, axis, delta, slot } = selection ?? {};
    try {
      requireInput(selection ?? {});
      if (busy() || !canBegin()) throw new ControlError(409, 'Aguarde a operação em andamento na AD5X.');
      inFlight = started = true;
      const reading = await readPrinter();
      startingFile = reading.printer.file;
      const station = stationReading(reading.detail);
      const capability = available(reading, station);
      const [cmd, args] = controlDetails(selection, capability, station);
      let before;
      if (action === 'jog') {
        let preflight;
        try {
          preflight = await readTcpPosition(printerHost, tcpPort);
        } catch {
          throw new ControlError(502, 'A porta TCP 8899 da AD5X não confirmou a posição inicial.');
        }
        if (!preflight.ready) throw new ControlError(409, 'A leitura TCP indica que os eixos estão ocupados.');
        before = preflight.position;
        const target = before[axis] + delta;
        if (!axes.every(key => before[key] >= 0 && before[key] <= 220) || target < 0 || target > 220 || (axis !== 'z' && before.z < 2)) {
          throw new ControlError(409, 'O passo está fora da área de 220 mm ou o bico está a menos de 2 mm da mesa para mover X/Y.');
        }
        const fresh = await readPrinter();
        const freshStation = stationReading(fresh.detail);
        controlDetails(selection, available(fresh, freshStation), freshStation);
      }
      submitted = true;
      const code = await control(cmd, args);
      if (code !== 0) return send(409, { error: `A AD5X recusou o comando (código ${code}).` });
      startWatch(action, slot, 'accepted', startingFile);
      if (action === 'jog') {
        for (let attempt = 0; attempt < 4; attempt++) {
          if (attempt) await delay(300);
          const after = await readTcpPosition(printerHost, tcpPort);
          const matching = axes.every(key => Math.abs(after.position[key] - before[key] - (key === axis ? delta : 0)) <= 0.06);
          if (after.ready && matching) return send(200, { ok: true, verified: true, position: after.position });
        }
        throw new ControlError(502, 'A posição por TCP não confirmou o movimento. Confira os eixos na AD5X antes de tentar novamente.');
      }
      if (action === 'shutdown') {
        const current = await readPrinter().catch(() => null);
        const verified = current?.detail.autoShutdown === args.automaticShutdown
          && (!selection.enabled || current.detail.autoShutdownTime === args.shutdownAfterTime);
        return send(200, { ok: true, verified });
      }
      return send(200, { ok: true, verified: false });
    } catch (error) {
      if (error instanceof ControlError) return send(error.status, { error: error.message });
      if (submitted) startWatch(action, slot, 'unconfirmed', startingFile);
      return send(502, { error: submitted ? 'Comando sem confirmação. Confira o estado na AD5X antes de repetir.' : 'Não foi possível consultar o estado da AD5X.' });
    } finally {
      if (started) inFlight = false;
    }
  }

  return { status, command, busy, snapshot, observe };
}
