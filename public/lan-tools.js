import { stateLabel } from './printer-state.js';
import { initializePalette } from './appearance-palette.js';

const el = id => document.getElementById(id);
const put = (id, value) => {
  const node = el(id);
  if (node.textContent !== value) node.textContent = value;
};
const decimal = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 3 });
const reading = (value, unit) => Number.isFinite(value) ? `${decimal.format(value)} ${unit}` : '—';
const dialog = el('lan-confirm');
const selectSlot = el('lan-slot');
const material = el('lan-material');
const color = el('lan-color');
const minutes = el('lan-minutes');
const buttons = [...document.querySelectorAll('[data-lan-action]')];
const relativeAction = {
  jog: 'lan-motion-message', extrude: 'lan-extrusion-message', 'z-trim': 'lan-z-message',
  'set-temperature': 'lan-temperature-message',
  level: 'lan-calibration-message', vibration: 'lan-calibration-message', 'clear-plate': 'lan-calibration-message',
  'ifs-config': 'lan-ifs-message', 'ifs-load': 'lan-ifs-message', 'ifs-unload': 'lan-ifs-message', shutdown: 'lan-shutdown-message',
};
const activityName = {
  level: 'Nivelamento', vibration: 'Compensação de vibração', 'ifs-load': 'Carregamento IFS', 'ifs-unload': 'Descarregamento IFS',
};
const activityState = {
  accepted: 'comando recebido. Aguardando o início na AD5X.',
  running: 'em andamento na AD5X.',
  finished: 'ciclo observado. A AD5X está ociosa novamente.',
  unconfirmed: 'resultado sem confirmação. Confira a tela da AD5X.',
  error: 'a AD5X informou um erro durante a operação.',
};
const confirmations = {
  level: () => ['Nivelar mesa', 'O bico percorre a mesa para medir sua superfície.', 'A mesa, a ponta do bico e a área de movimento estão livres.'],
  vibration: () => ['Calibrar vibração', 'A AD5X movimenta os eixos durante o teste de vibração.', 'A mesa, a ponta do bico e a área de movimento estão livres.'],
  'clear-plate': () => ['Confirmar mesa livre', 'A confirmação libera o aviso de remoção da peça na AD5X.', 'Removi a peça e todos os resíduos da mesa.'],
  jog: ({ axis, delta }) => [`Mover ${axis.toUpperCase()} ${reading(delta, 'mm')}`, 'O painel confere a posição antes e depois de enviar o passo.', 'A área de movimento está livre e posso observar os eixos.'],
  'ifs-load': ({ slot }) => [`Carregar slot ${slot}`, 'O IFS conduz o filamento até o extrusor e pode aquecer o bico.', 'O caminho do filamento e a área do bico estão livres.'],
  'ifs-unload': ({ slot }) => [`Descarregar slot ${slot}`, 'O IFS puxa o filamento de volta com o bico aquecido.', 'O caminho do filamento está livre e o bico está na temperatura adequada para o material.'],
  extrude: ({ delta }) => [delta > 0 ? 'Extrudar filamento' : 'Retrair filamento', `O extrusor movimenta ${reading(Math.abs(delta), 'mm')} de filamento.`, 'A área do bico está livre e o bico está na temperatura adequada para o material.'],
  'set-temperature': ({ heater, value }) => [heater === 'nozzle' ? 'Aquecer bico' : 'Aquecer mesa', `O alvo será ${reading(value, '°C')}.`, 'A superfície está livre de objetos e posso acompanhar o aquecimento.'],
  'z-trim': ({ delta }) => ['Ajustar Z durante a impressão', `O painel soma ${reading(delta, 'mm')} à leitura atual. Observe a primeira camada ao alterar a distância entre o bico e a mesa.`, 'Estou acompanhando a impressão e a área de movimento está livre.'],
};
let printer;
let sending = false;
let refreshing;
let timer;
let pending;
let slotSignature;
let editingSlot = false;
let editingTimer = false;

initializePalette();

async function request(path, body) {
  const response = await fetch(`/api/tools/${path}`, {
    signal: AbortSignal.timeout(body ? 20000 : 10000),
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'A solicitação falhou.');
  return data;
}

function selectedSlot() {
  return printer?.slots.find(slot => slot.id === Number(selectSlot.value));
}

function loadSlotForm() {
  editingSlot = false;
  const current = selectedSlot();
  material.value = current?.material ?? '';
  color.value = current?.color || '#ffffff';
}

function renderSlots() {
  if (!printer) return;
  const { slots, station } = printer;
  const signature = JSON.stringify([slots, station.activeSlot]);
  if (signature === slotSignature) return;
  slotSignature = signature;
  const chosen = Number(selectSlot.value);
  selectSlot.replaceChildren(...(slots.length ? slots.map(({ id }) => new Option(`Slot ${id}`, String(id))) : [new Option('Sem leitura', '')]));
  const found = slots.some(slot => slot.id === chosen);
  if (found) selectSlot.value = String(chosen);
  if (!found || !editingSlot) loadSlotForm();
  const tiles = slots.map(slot => {
    const tile = document.createElement('li');
    const title = document.createElement('strong');
    const details = document.createElement('small');
    const active = station.activeSlot === slot.id;
    title.textContent = active ? `Slot ${slot.id} · ativo` : `Slot ${slot.id}`;
    details.textContent = [slot.material, slot.loaded === true ? 'Filamento detectado' : slot.loaded === false ? 'Vazio' : 'Sensor indisponível'].filter(Boolean).join(' · ');
    if (slot.color) {
      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      swatch.style.backgroundColor = slot.color;
      swatch.setAttribute('aria-hidden', 'true');
      title.prepend(swatch);
    }
    tile.append(title, details);
    tile.toggleAttribute('data-active', active);
    return tile;
  });
  el('lan-slots').replaceChildren(...tiles);
}

function renderControls() {
  const slot = selectedSlot();
  const locked = sending || !printer || printer.busy;
  for (const button of buttons) {
    const { lanAction } = button.dataset;
    const available = !locked && printer.actions[lanAction];
    const slotAllows = lanAction === 'ifs-load' ? slot?.loaded === true
      : lanAction === 'ifs-unload' ? slot?.loaded === true && slot.id === printer.station.activeSlot : true;
    button.disabled = !available || !slotAllows;
  }
  selectSlot.disabled = !printer?.slots.length || sending;
  material.disabled = color.disabled = locked || !printer.actions['ifs-config'];
  el('lan-temperature').disabled = locked || !printer.actions['set-temperature'];
  minutes.disabled = locked || !printer.actions.shutdown;
}

function render(message) {
  const connection = el('connection');
  connection.toggleAttribute('data-error', !printer || Boolean(printer.error));
  connection.toggleAttribute('data-calibrating', printer?.state === 'calibrate_doing');
  put('connection', printer ? [stateLabel(printer.state), printer.error && `Código ${printer.error}`].filter(Boolean).join(' · ') : message);
  put('lan-device', printer?.name || 'Flashforge AD5X');
  put('lan-firmware', printer?.firmware || '—');
  put('lan-file', printer?.file || '—');
  put('lan-nozzle', reading(printer?.nozzle, '°C'));
  put('lan-bed', reading(printer?.bed, '°C'));
  for (const heater of ['nozzle', 'bed']) {
    const target = printer?.[`${heater}Target`];
    put(`lan-${heater}-target`, Number.isFinite(target) ? `Alvo ${reading(target, '°C')}` : '');
  }
  put('lan-offset', reading(printer?.zOffset, 'mm'));
  el('lan-z-section').hidden = !printer?.actions['z-trim'];
  el('lan-clear-plate').hidden = !printer?.actions['clear-plate'];
  const activity = printer?.activity;
  el('lan-calibration-note').hidden = !printer || printer.actions.level || Boolean(activity);
  el('lan-activity').hidden = !activity;
  if (activity) {
    const slot = activity.slot ? ` no slot ${activity.slot}` : '';
    put('lan-activity', `${activityName[activity.kind]}${slot} · ${activityState[activity.phase]}`);
  }
  const station = printer?.station;
  const stationText = { 0: 'Em espera', 1: 'Carregando', 2: 'Descarregando', 3: 'Cancelando' }[station?.action];
  const activeSlot = station?.activeSlot;
  put('lan-station', stationText ? [stationText, station.targetSlot && `slot ${station.targetSlot}`].filter(Boolean).join(' · ')
    : activeSlot ? `Slot ${activeSlot} ativo` : printer?.slots.length ? '' : 'Aguardando leitura do IFS.');
  if (!printer) {
    el('lan-slots').replaceChildren();
    slotSignature = undefined;
  }
  renderSlots();

  const minimum = printer?.minimumNozzle || 180;
  put('lan-hot-note', printer?.hot ? 'Confira se a temperatura do bico é adequada ao filamento.'
    : `Aqueça o bico até a temperatura adequada ao material. O painel exige pelo menos ${minimum} °C.`);
  const shutdown = printer?.shutdown;
  el('lan-shutdown-section').hidden = !shutdown;
  if (shutdown) {
    put('lan-shutdown-note', shutdown.enabled ? `Programado em ${shutdown.minutes} min após concluir.` : 'Temporizador desativado.');
    if (!editingTimer && shutdown.minutes >= 1 && shutdown.minutes <= 120) minutes.value = shutdown.minutes;
  }
  renderControls();
}

function refresh() {
  if (refreshing) return refreshing;
  clearTimeout(timer);
  el('lan-refresh').disabled = true;
  refreshing = (async () => {
    try {
      printer = await request('lan-status');
      render();
    } catch (error) {
      printer = undefined;
      render(error.message || 'Sem conexão com a AD5X.');
    } finally {
      refreshing = undefined;
      el('lan-refresh').disabled = false;
      timer = setTimeout(refresh, printer?.busy ? 1800 : 5000);
    }
  })();
  return refreshing;
}

function selectCommand(button) {
  const { lanAction: action, axis, direction, off } = button.dataset;
  const sign = Number(direction);
  switch (action) {
    case 'jog': return { action, axis, delta: sign * Number(el(axis === 'z' ? 'lan-z-step' : 'lan-xy-step').value) };
    case 'extrude': return { action, delta: sign * Number(el('lan-extrude-step').value) };
    case 'set-temperature': return { action, heater: el('lan-heater').value, value: off === undefined ? el('lan-temperature').valueAsNumber : 0 };
    case 'z-trim': return { action, delta: sign * Number(el('lan-trim-step').value) };
    case 'ifs-load':
    case 'ifs-unload': return { action, slot: Number(selectSlot.value) };
    case 'ifs-config': return { action, slot: Number(selectSlot.value), material: material.value, color: color.value };
    case 'shutdown': return { action, enabled: off === undefined, minutes: minutes.valueAsNumber };
    default: return { action };
  }
}

function showConfirmation(command) {
  const [title, description, clearance] = confirmations[command.action](command);
  const homed = command.action === 'jog';
  const hot = ['ifs-load', 'ifs-unload', 'extrude'].includes(command.action);
  pending = command;
  el('lan-confirm-form').reset();
  put('lan-confirm-title', title);
  put('lan-confirm-description', description);
  put('lan-confirm-clear-text', clearance);
  el('lan-confirm-homed-row').hidden = !homed;
  el('lan-confirm-homed').required = homed;
  el('lan-confirm-hot-row').hidden = !hot;
  el('lan-confirm-hot').required = hot;
  dialog.showModal();
}

async function sendCommand(command) {
  if (sending) return;
  const message = relativeAction[command.action];
  const field = el(message);
  sending = true;
  field.removeAttribute('data-error');
  put(message, 'Enviando comando…');
  renderControls();
  try {
    const result = await request('lan', command);
    if (command.action === 'ifs-config') editingSlot = false;
    if (command.action === 'shutdown') editingTimer = false;
    const details = result.position ? Object.entries(result.position).map(([axis, value]) => `${axis.toUpperCase()} ${reading(value, 'mm')}`).join(' · ') : '';
    if (details) put(message, `Posição confirmada por TCP. ${details}`);
    else if (command.action === 'shutdown' && result.verified) put(message, 'A AD5X confirmou a configuração do temporizador.');
    else if (activityName[command.action]) put(message, 'Comando recebido. Acompanhe o estado da operação.');
    else put(message, 'Comando recebido. Confira a leitura ou a tela da AD5X.');
  } catch (error) {
    field.setAttribute('data-error', '');
    put(message, error.message || 'Não foi possível confirmar o comando.');
  } finally {
    await refreshing;
    await refresh();
    sending = false;
    renderControls();
  }
}

for (const button of buttons) {
  if (button.type === 'submit') continue;
  button.addEventListener('click', () => {
    const command = selectCommand(button);
    if (confirmations[command.action] && (command.action !== 'set-temperature' || command.value > 0)) showConfirmation(command);
    else sendCommand(command);
  });
}

for (const id of ['lan-ifs-form', 'lan-shutdown-form', 'lan-temperature-form']) {
  el(id).addEventListener('submit', event => {
    event.preventDefault();
    const button = event.submitter ?? event.currentTarget.querySelector('button[type="submit"]');
    if (button.disabled) return;
    const command = selectCommand(button);
    if (command.action === 'set-temperature') showConfirmation(command);
    else sendCommand(command);
  });
}

el('lan-confirm-cancel').addEventListener('click', () => dialog.close());
el('lan-confirm-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!pending) return;
  const command = {
    ...pending, clearArea: el('lan-confirm-clear').checked,
    hotArea: el('lan-confirm-hot').checked, homed: el('lan-confirm-homed').checked,
  };
  dialog.close();
  sendCommand(command);
});
selectSlot.addEventListener('change', () => {
  loadSlotForm();
  renderControls();
});
material.addEventListener('input', () => { editingSlot = true; });
color.addEventListener('input', () => { editingSlot = true; });
minutes.addEventListener('input', () => { editingTimer = true; });
el('lan-heater').addEventListener('change', () => {
  const input = el('lan-temperature');
  input.max = el('lan-heater').value === 'bed' ? 100 : 265;
  input.placeholder = `1–${input.max}`;
  input.value = '';
});
el('lan-refresh').addEventListener('click', refresh);
refresh();
