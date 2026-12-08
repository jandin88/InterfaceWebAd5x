import { isCalibrating, stateLabel } from './printer-state.js';
import { currentPrintInputs, estimatePrintCosts } from './print-cost.mjs';
import { appearanceKey, applyPalette, systemDarkTheme } from './appearance-palette.js';

const el = id => document.getElementById(id);
const put = (id, text) => { el(id).textContent = text; };
const missing = '—';
const readyStates = new Set(['ready', 'idle', 'completed']);
const validColor = color => /^#[\da-f]{6}$/i.test(color);
const gramsText = grams => `${grams.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} g`;
const reais = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const kwhFormat = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 3 });
const dateText = at => new Date(at).toLocaleString('pt-BR');
const validSlot = slot => slot?.loaded && slot.material && validColor(slot.color);
const chartHistoryKey = 'ad5x-temperature-history';
const minute = 60 * 1000;
const chartHistoryLimit = 30 * minute;
const chartSampleLimit = 1800;
const samples = restoreTemperatureSamples();
const fileThumbnailUrl = name => `/api/file-thumbnail?${new URLSearchParams({ name })}`;
const lastJobThumbnail = el('last-job-thumbnail');
let legacyLastJob;
let printerReading;
let printerFiles = [];
let panel = { queue: [], stock: {}, history: [] };

function printCostView(input) {
  const { filamentCents, energyCents, kwh, totalCents } = estimatePrintCosts(input, panel);
  const subtotal = totalCents ?? filamentCents ?? energyCents;
  const filament = filamentCents !== null ? reais.format(filamentCents / 100) : 'indisponível';
  const energy = energyCents !== null ? `${reais.format(energyCents / 100)} (${kwhFormat.format(kwh)} kWh)` : 'indisponível';
  return {
    label: totalCents !== null ? 'Custo total estimado' : subtotal !== null ? 'Custo parcial estimado' : 'Custo estimado',
    amount: subtotal === null ? missing : reais.format(subtotal / 100),
    detail: `Filamento ${filament} · Energia ${energy}`,
  };
}

function renderCostBlock(prefix, input) {
  const { label, amount, detail } = printCostView(input);
  put(`${prefix}-label`, label);
  put(`${prefix}-amount`, amount);
  put(`${prefix}-detail`, detail);
}

function renderCurrentCost(data = printerReading) {
  el('job-cost').hidden = !data?.canCancel;
  if (data?.canCancel) renderCostBlock('job-cost', currentPrintInputs(data, printerFiles));
}

try { legacyLastJob = JSON.parse(localStorage.getItem('ad5x-last-job')); } catch {}
lastJobThumbnail.addEventListener('load', () => { lastJobThumbnail.hidden = false; });
lastJobThumbnail.addEventListener('error', () => { lastJobThumbnail.hidden = true; });

const appearanceOptions = {
  theme: ['light', 'dark', 'system', 'oled', 'ocean', 'forest', 'sand'],
  accent: ['mint', 'blue', 'amber', 'violet', 'rose'],
  density: ['comfortable', 'compact'],
  files: ['gallery', 'list'],
  chart: ['10', '5', '30'],
};
const configurablePanels = ['temperature-panel', 'filament-panel', 'last-job-panel', 'file-panel', 'queue-panel', 'history-panel'];
const appearanceForm = el('appearance-form');
const workspaceLinks = [...document.querySelectorAll('.workspace-nav a[href="/"], .workspace-nav a[href^="/#"]')];
let chartMinutes = 10;

function applyTheme() {
  applyPalette({ theme: el('appearance-theme').value, accent: el('appearance-accent').value, density: el('appearance-density').value });
}

function syncWorkspaceSelection() {
  const section = workspaceLinks.find(link => !link.hidden && link.hash && link.hash === window.location.hash);
  for (const link of workspaceLinks) {
    if (link === section) link.setAttribute('aria-current', 'location');
    else if (!section && !link.hash) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function applyAppearance(saved) {
  for (const [name, options] of Object.entries(appearanceOptions)) {
    const value = options.includes(saved?.[name]) ? saved[name] : options[0];
    el(`appearance-${name}`).value = value;
    if (name === 'files') document.documentElement.dataset.files = value;
  }
  applyTheme();
  chartMinutes = Number(el('appearance-chart').value);
  for (const id of configurablePanels) {
    const visible = saved?.panels?.[id] !== false;
    el(`appearance-show-${id}`).checked = visible;
    el(id).hidden = !visible;
    const link = workspaceLinks.find(link => link.hash === `#${id}`);
    if (link) link.hidden = !visible;
  }
  syncWorkspaceSelection();
  renderTemperatures();
}

function saveAppearance() {
  const preferences = Object.fromEntries(Object.keys(appearanceOptions).map(name => [name, el(`appearance-${name}`).value]));
  preferences.panels = Object.fromEntries(configurablePanels.map(id => [id, el(`appearance-show-${id}`).checked]));
  applyAppearance(preferences);
  try { localStorage.setItem(appearanceKey, JSON.stringify(preferences)); } catch {}
}

try { applyAppearance(JSON.parse(localStorage.getItem(appearanceKey))); } catch { applyAppearance(); }
window.addEventListener('hashchange', syncWorkspaceSelection);
el('appearance-open').addEventListener('click', () => el('appearance-dialog').showModal());
el('appearance-reset').addEventListener('click', () => { applyAppearance(); saveAppearance(); });
appearanceForm.addEventListener('change', saveAppearance);
systemDarkTheme.addEventListener('change', () => {
  if (el('appearance-theme').value !== 'system') return;
  applyTheme();
  renderTemperatures();
});

function renderLastJob(retryThumbnail = false) {
  const lastJob = panel.history[0] ?? legacyLastJob;
  if (!lastJob?.file) return;
  put('last-job-file', lastJob.file);
  const thumbnailUrl = fileThumbnailUrl(lastJob.file);
  if (lastJobThumbnail.getAttribute('src') !== thumbnailUrl || (retryThumbnail && lastJobThumbnail.hidden)) {
    lastJobThumbnail.hidden = true;
    lastJobThumbnail.src = thumbnailUrl;
  }
  put('last-job-state', lastJob.state ? stateLabel(lastJob.state) : lastJob.completed ? 'Concluída' : 'Conclusão não confirmada');
  const progress = Number.isFinite(lastJob.progress) ? ` · ${lastJob.progress}%` : '';
  put('last-job-reading', `Último registro: ${dateText(lastJob.updatedAt ?? lastJob.at)}${progress}`);
}

function renderFinish(data, at) {
  const finish = el('finish');
  finish.hidden = data?.state !== 'printing' || !Number.isFinite(data.remaining) || data.remaining <= 0;
  if (!finish.hidden) {
    const eta = new Date(at + data.remaining * 1000);
    const timeOptions = { hour: '2-digit', minute: '2-digit' };
    const label = eta.toDateString() === new Date(at).toDateString()
      ? eta.toLocaleTimeString('pt-BR', timeOptions)
      : eta.toLocaleString('pt-BR', { ...timeOptions, day: '2-digit', month: '2-digit' });
    finish.textContent = `Previsão de término: ${label}`;
  }
}

function restoreTemperatureSamples(at = Date.now()) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(chartHistoryKey));
    if (Array.isArray(saved)) {
      return saved.filter(sample => Number.isFinite(sample?.at) && sample.at >= at - chartHistoryLimit && sample.at <= at
        && (Number.isFinite(sample.nozzle) || Number.isFinite(sample.bed)))
        .sort((a, b) => a.at - b.at).slice(-chartSampleLimit);
    }
  } catch {}
  return [];
}

function renderTemperatures(data, at = Date.now()) {
  const previousCount = samples.length;
  const hasReading = Number.isFinite(data?.nozzle) || Number.isFinite(data?.bed);
  if (hasReading) samples.push({ at, nozzle: data.nozzle, bed: data.bed });
  while (samples.length && (samples[0].at < at - chartHistoryLimit || samples.length > chartSampleLimit)) samples.shift();
  if (hasReading || samples.length !== previousCount) {
    try { sessionStorage.setItem(chartHistoryKey, JSON.stringify(samples)); } catch {}
  }
  const chartWindow = chartMinutes * minute;
  const visibleSamples = samples.filter(sample => sample.at >= at - chartWindow && sample.at <= at);
  const values = visibleSamples.flatMap(sample => [sample.nozzle, sample.bed]).filter(Number.isFinite);
  const chart = el('temperature-chart');
  chart.setAttribute('aria-label', `Histórico de temperatura do bico e da mesa nos últimos ${chartMinutes} minutos`);
  put('temperature-window', `Últimos ${chartMinutes} min`);
  chart.hidden = el('temperature-legend').hidden = values.length === 0;
  el('temperature-chart-message').hidden = !chart.hidden;
  if (chart.hidden) return;

  const ctx = chart.getContext('2d');
  const [left, top, right, bottom] = [54, 12, chart.width - 12, chart.height - 30];
  const max = Math.max(100, Math.ceil(Math.max(...values) / 50) * 50);
  const x = timestamp => right - (at - timestamp) / chartWindow * (right - left);
  const y = value => bottom - value / max * (bottom - top);
  ctx.clearRect(0, 0, chart.width, chart.height);
  ctx.font = '18px system-ui';
  const colors = getComputedStyle(chart);
  ctx.fillStyle = colors.getPropertyValue('--muted').trim();
  ctx.strokeStyle = colors.getPropertyValue('--edge').trim();
  ctx.lineWidth = 1;
  for (const tick of [0, max / 2, max]) {
    ctx.beginPath();
    ctx.moveTo(left, y(tick));
    ctx.lineTo(right, y(tick));
    ctx.stroke();
    ctx.fillText(`${tick}°`, 0, y(tick) + 6);
  }
  ctx.fillText(`−${chartMinutes} min`, left, chart.height - 6);
  ctx.fillText('Agora', right - 52, chart.height - 6);
  for (const part of ['nozzle', 'bed']) {
    ctx.strokeStyle = ctx.fillStyle = colors.getPropertyValue(`--${part}`).trim();
    ctx.lineWidth = 3;
    let previous;
    for (const sample of visibleSamples) {
      if (!Number.isFinite(sample[part])) { previous = undefined; continue; }
      ctx.beginPath();
      if (previous && sample.at - previous.at <= 20000) {
        ctx.moveTo(x(previous.at), y(previous[part]));
        ctx.lineTo(x(sample.at), y(sample[part]));
        ctx.stroke();
      } else {
        ctx.arc(x(sample.at), y(sample[part]), 3, 0, 2 * Math.PI);
        ctx.fill();
      }
      previous = sample;
    }
  }
}

function time(seconds) {
  if (seconds === null || seconds < 0) return missing;
  const minutes = Math.floor(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}min` : `${minutes}min`;
}

function temperature(value) {
  return value === null ? missing : `${Math.round(value)} °C`;
}

function colorSwatch(color) {
  const swatch = document.createElement('span');
  swatch.className = 'swatch';
  swatch.style.backgroundColor = color;
  return swatch;
}

function spoolFor(slot) {
  if (!validSlot(slot)) return;
  const saved = panel.stock[slot.id + 1];
  return saved?.color === slot.color && saved.material === slot.material ? saved : undefined;
}

let slotsSignature;
function renderSlots(slots = printerReading?.slots ?? [], activeSlot = printerReading?.activeSlot) {
  const signature = JSON.stringify([slots, activeSlot, panel.stock]);
  if (signature === slotsSignature) return;
  slotsSignature = signature;
  el('slots').replaceChildren(...Array.from({ length: 4 }, (_, id) => {
    const slot = slots.find(item => item.id === id);
    const item = document.createElement('li');
    const label = document.createElement('small');
    const active = id === activeSlot;
    item.toggleAttribute('data-active', active);
    label.textContent = `Canal ${id + 1}${active ? ' · Em uso' : ''}`;
    item.append(label);
    if (slot?.loaded && validColor(slot.color)) {
      item.style.setProperty('--slot-color', slot.color);
      item.append(colorSwatch(slot.color));
    }
    item.append(slot?.loaded === false ? 'Vazio' : slot?.material || (slot?.loaded ? 'Carregado' : missing));
    const saved = panel.stock[id + 1];
    const matching = spoolFor(slot);
    if (validSlot(slot) || saved) {
      const note = document.createElement('small');
      note.className = 'stock-note';
      note.textContent = matching ? `${gramsText(matching.grams)} restantes` : saved
        ? 'Peso de uma leitura anterior' : 'Peso não informado';
      const edit = document.createElement('button');
      edit.className = 'secondary-button compact-button';
      edit.type = 'button';
      edit.textContent = matching ? 'Editar peso' : 'Estoque';
      edit.setAttribute('aria-label', `Estoque do canal ${id + 1}`);
      edit.addEventListener('click', () => openStock(id));
      item.append(note, edit);
    }
    return item;
  }));
}

const ifsErrors = new Map([
  ['E0108', 'O sensor não detectou a chegada do filamento ao extrusor. Confira o percurso pelo tubo guia.'],
  ['E0109', 'O IFS detectou que o filamento parou de avançar. Confira se o carretel está enroscado ou se há obstrução.'],
  ['E0114', 'O seletor do IFS não encontrou a posição inicial. Confira a mensagem na tela da AD5X.'],
]);

function ifsErrorMessage(code) {
  const match = /^E010([0-7])$/.exec(code);
  if (!match) return ifsErrors.get(code);
  const index = Number(match[1]);
  const channel = index % 4 + 1;
  return index < 4
    ? `Canal ${channel}: o filamento não avançou a tempo. Confira o carretel e o tubo guia.`
    : `Canal ${channel}: o filamento não recuou a tempo. Confira se há um trecho preso no caminho.`;
}

function renderIfs(data) {
  printerReading = data;
  renderSlots();
  const code = data?.error?.trim().toUpperCase() ?? '';
  const explanation = ifsErrorMessage(code);
  const message = explanation ? `${code} · ${explanation}` : data ? '' : 'Leitura do IFS indisponível.';
  const notice = el('ifs-message');
  notice.toggleAttribute('data-error', Boolean(explanation));
  if (notice.textContent !== message) notice.textContent = message;
}

function renderJobState(data) {
  const state = typeof data?.state === 'string' ? data.state.trim().toLowerCase() : '';
  const { kind, phase } = data?.calibration ?? {};
  const calibrationName = kind === 'level' ? 'Nivelamento da mesa' : kind === 'vibration' ? 'Compensação de vibração' : '';
  const calibrating = isCalibrating(state) || (state === 'busy' && phase === 'running' && Boolean(calibrationName));
  const label = calibrating ? ['Calibrando', calibrationName].filter(Boolean).join(' · ') : stateLabel(state);
  el('calibration-activity').hidden = !calibrating;
  el('connection').toggleAttribute('data-calibrating', calibrating);
  if (calibrating) put('calibration-title', label);
  el('job-state').dataset.state = calibrating ? 'calibrate_doing' : state;
  put('job-state', label);
  return label;
}

function render(data) {
  put('device', [data.name, data.firmware].filter(Boolean).join(' · ') || 'Monitor da impressora');
  put('filename', data.file || 'Sem arquivo ativo');
  put('percent', data.progress === null ? missing : `${data.progress}%`);
  el('progress').value = data.progress ?? 0;
  put('elapsed', time(data.elapsed));
  put('remaining', time(data.remaining));
  put('layers', data.layer === null ? missing : `${data.layer} / ${data.totalLayers ?? missing}`);
  for (const part of ['nozzle', 'bed']) {
    put(part, temperature(data[part]));
    put(`${part}Target`, data[`${part}Target`] === null ? '' : `Definida em ${temperature(data[`${part}Target`])}`);
  }
  renderIfs(data);
}

async function read(path, options = {}) {
  const response = await fetch(path, { signal: AbortSignal.timeout(7000), ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function post(path, body, timeout = 15000) {
  return read(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(timeout),
    body: JSON.stringify(body),
  });
}

const diagnosticsDialog = el('diagnostics-dialog');
const diagnosticsRetry = el('diagnostics-retry');

async function testConnection() {
  if (diagnosticsRetry.disabled) return;
  diagnosticsRetry.disabled = true;
  put('diagnostics-message', 'Consultando a impressora a partir do servidor do painel…');
  const list = el('diagnostics-checks');
  list.replaceChildren();
  try {
    const checks = await read('/api/diagnostics');
    list.replaceChildren(...checks.map(check => {
      const item = document.createElement('li');
      const label = document.createElement('strong');
      const details = document.createElement('p');
      item.dataset.status = check.status;
      label.textContent = check.name;
      details.textContent = check.message;
      item.append(label, details);
      return item;
    }));
    put('diagnostics-message', checks.every(check => check.status === 'ok') ? 'Conexão confirmada.' : 'O teste encontrou um problema. Confira as etapas abaixo.');
  } catch (error) {
    put('diagnostics-message', error.name === 'Error' ? error.message : 'O servidor do painel não respondeu ao teste.');
  } finally {
    diagnosticsRetry.disabled = false;
  }
}

el('diagnostics-open').addEventListener('click', () => {
  diagnosticsDialog.showModal();
  testConnection();
});
diagnosticsRetry.addEventListener('click', testConnection);

const stopDialog = el('stop-dialog');
const stopButton = el('job-stop');
const jobToggle = el('job-toggle');
let activeStopFile;
let confirmedStopFile;
let sendingStop = false;
let sendingJob = false;
let jobCommandPending;

function renderJobControls(data) {
  activeStopFile = data?.canCancel ? data.file : undefined;
  stopButton.hidden = !activeStopFile;
  stopButton.disabled = sendingStop || sendingJob;
  const action = data?.jobAction;
  if (jobCommandPending && (jobCommandPending.file !== data?.file || jobCommandPending.action !== action
    || Date.now() >= jobCommandPending.expiresAt)) jobCommandPending = undefined;
  jobToggle.hidden = !action;
  jobToggle.disabled = sendingJob || sendingStop || Boolean(jobCommandPending);
  jobToggle.textContent = action === 'resume' ? 'Retomar impressão' : 'Pausar impressão';
}

jobToggle.addEventListener('click', async () => {
  const { jobAction: action, file } = printerReading ?? {};
  if (!action || !file || jobToggle.disabled) return;
  sendingJob = true;
  renderJobControls(printerReading);
  put('job-stop-message', action === 'pause' ? 'Solicitando pausa…' : 'Solicitando retomada…');
  try {
    await post('/api/job', { fileName: file, action });
    jobCommandPending = { action, file, expiresAt: Date.now() + 10000 };
    put('job-stop-message', 'Comando recebido pela AD5X. Acompanhe o estado no painel.');
    refresh();
  } catch (error) {
    put('job-stop-message', error.message || 'Comando sem confirmação. Confira a tela da AD5X.');
  } finally {
    sendingJob = false;
    renderJobControls(printerReading);
  }
});

stopButton.addEventListener('click', () => {
  if (!activeStopFile || stopButton.disabled) return;
  confirmedStopFile = activeStopFile;
  put('stop-file', confirmedStopFile);
  stopDialog.returnValue = '';
  stopDialog.showModal();
});

stopDialog.addEventListener('close', async () => {
  if (stopDialog.returnValue !== 'stop' || sendingStop) return;
  if (!activeStopFile || confirmedStopFile !== activeStopFile) {
    put('job-stop-message', 'A impressão mudou. Confira o estado atual da AD5X.');
    return;
  }
  sendingStop = true;
  renderJobControls(printerReading);
  put('job-stop-message', 'Enviando pedido de cancelamento…');
  try {
    await read('/api/cancel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(11000),
      body: JSON.stringify({ fileName: confirmedStopFile }),
    });
    put('job-stop-message', 'Pedido de cancelamento recebido pela AD5X. Acompanhe o estado no painel.');
    refresh();
  } catch (error) {
    put('job-stop-message', error.name === 'Error' ? error.message : 'Cancelamento sem confirmação. Confira a tela da AD5X.');
  } finally {
    sendingStop = false;
    renderJobControls(printerReading);
  }
});

const stockDialog = el('stock-dialog');
const stockGrams = el('stock-grams');
let editingStock;
let savingStock = false;

function openStock(id) {
  const slot = printerReading?.slots.find(item => item.id === id);
  editingStock = { id, slot };
  const saved = spoolFor(slot);
  const label = el('stock-slot');
  label.textContent = `Canal ${id + 1}`;
  if (validSlot(slot)) label.append(` · ${slot.material} `, colorSwatch(slot.color), slot.color.toUpperCase());
  put('stock-message', validSlot(slot) ? '' : 'O IFS precisa informar o filamento carregado para salvar um peso.');
  stockGrams.value = saved?.grams ?? '';
  stockGrams.disabled = el('stock-save').disabled = !validSlot(slot);
  el('stock-clear').hidden = !panel.stock[id + 1];
  stockDialog.showModal();
}

async function saveStock(grams) {
  if (savingStock || !editingStock) return;
  savingStock = true;
  el('stock-save').disabled = el('stock-clear').disabled = el('stock-close').disabled = true;
  const { id, slot } = editingStock;
  put('stock-message', 'Salvando…');
  try {
    await post('/api/stock', { slotId: id + 1, grams, color: slot?.color, material: slot?.material });
    await refreshWorkspace();
    stockDialog.close();
    put('stock-status', `Estoque do canal ${id + 1} atualizado.`);
  } catch (error) {
    put('stock-message', error.message);
  } finally {
    savingStock = false;
    el('stock-save').disabled = !validSlot(slot);
    el('stock-clear').disabled = el('stock-close').disabled = false;
  }
}

stockDialog.addEventListener('cancel', event => { if (savingStock) event.preventDefault(); });
el('stock-close').addEventListener('click', () => stockDialog.close());
el('stock-clear').addEventListener('click', () => saveStock(null));
el('stock-form').addEventListener('submit', event => {
  event.preventDefault();
  saveStock(stockGrams.valueAsNumber);
});

let canAdjust = false;
let adjusting = false;
let adjustReading;
let adjustValueEdited = false;
const adjustSetting = el('adjust-setting');
const adjustValue = el('adjust-value');

function renderAdjustmentValues() {
  const { current, measured, unit, min, max } = adjustSetting.selectedOptions[0].dataset;
  const currentValue = adjustReading?.[current];
  const displayedValue = measured ? adjustReading?.[measured] : currentValue;
  const formatted = value => `${value.toLocaleString('pt-BR', { maximumFractionDigits: 1 })}${unit === '%' ? '' : ' '}${unit}`;
  put('adjust-current-label', measured ? 'Temperatura atual' : 'Valor atual');
  put('adjust-current', Number.isFinite(displayedValue) ? formatted(displayedValue) : missing);
  el('adjust-configured').hidden = !measured || !Number.isFinite(currentValue);
  if (!el('adjust-configured').hidden) put('adjust-configured', `Definida em ${formatted(currentValue)}`);
  adjustValue.min = min;
  adjustValue.max = max;
  put('adjust-value-label', `${measured ? 'Nova temperatura' : 'Novo valor'} (${unit})`);
  if (!adjustValueEdited) {
    const rounded = Math.round(currentValue);
    const suggested = canAdjust && Number.isFinite(currentValue) && rounded >= Number(min) && rounded <= Number(max) ? String(rounded) : '';
    if (adjustValue.value !== suggested) adjustValue.value = suggested;
  }
}

function renderAdjustments(data) {
  const wasEnabled = canAdjust;
  adjustReading = data;
  canAdjust = data?.state === 'printing' && !data.error;
  el('printing-adjustments').hidden = !canAdjust;
  el('adjust-fields').disabled = !canAdjust || adjusting;
  renderAdjustmentValues();
  if (!adjusting && wasEnabled !== canAdjust) put('adjust-message', '');
}

adjustSetting.addEventListener('change', () => {
  adjustValueEdited = false;
  renderAdjustmentValues();
});
adjustValue.addEventListener('input', () => { adjustValueEdited = true; });

el('adjust-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!canAdjust || adjusting) return;
  const setting = adjustSetting.value;
  const value = adjustValue.valueAsNumber;
  adjusting = el('adjust-fields').disabled = true;
  put('adjust-message', 'Enviando ajuste…');
  try {
    await read('/api/adjust', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(11000), body: JSON.stringify({ setting, value }) });
    put('adjust-message', 'A AD5X aceitou o ajuste. Confira o valor na próxima leitura.');
    refresh();
  } catch (error) {
    put('adjust-message', error.name === 'Error' ? error.message : 'Ajuste sem confirmação. Confira o valor na impressora.');
  } finally {
    adjusting = false;
    el('adjust-fields').disabled = !canAdjust;
  }
});

const printDialog = el('print-dialog');
const printStart = el('print-start');
const printQueue = el('print-queue');
let printContext;
let sendingPrint = false;

function renderPrintCost() {
  if (!printContext) return;
  const file = printContext.file;
  const price = panel.filamentPriceCentsPerKg;
  renderCostBlock('print-cost', file);
  const basis = el('print-cost-basis');
  const filament = file.weight > 0 && Number.isSafeInteger(price) ? `${gramsText(file.weight)} a ${reais.format(price / 100)}/kg` : '';
  const energy = file.time > 0 && panel.energy
    ? `${time(file.time)} a ${panel.energy.watts} W e ${reais.format(panel.energy.centsPerKwh / 100)}/kWh` : '';
  basis.textContent = [filament, energy].filter(Boolean).join(' · ');
  basis.hidden = !basis.textContent;
}

function selectedMappings() {
  return Array.from(el('print-mappings').querySelectorAll('input:checked'), input => ({
    toolId: Number(input.dataset.toolId), slotId: Number(input.value), slotColor: input.dataset.slotColor,
  }));
}

function compatible(tool, slot) {
  return validSlot(slot) && slot.material.toUpperCase() === tool.material.toUpperCase();
}

function updatePrintPreflight() {
  if (!printContext) return;
  const { file, printer, queueId } = printContext;
  const mappings = selectedMappings();
  const slots = printer?.slots ?? [];
  const ready = readyStates.has(printer?.state) && !printer.error;
  const checks = [
    [ready ? 'ok' : 'waiting', !printer ? 'Aguardando leitura da AD5X.' : ready ? 'Impressora pronta. Confira se a mesa está livre.' :
      printer.error ? 'Resolva o erro na AD5X antes de iniciar.' : isCalibrating(printer.state) ? 'Aguarde a AD5X terminar a calibração.' :
        'A impressora precisa ficar pronta para iniciar.'],
  ];
  const counts = new Map();
  for (const tool of file.tools) {
    const material = tool.material.toUpperCase();
    counts.set(material, (counts.get(material) ?? 0) + 1);
  }
  const shortages = [...counts].filter(([material, count]) =>
    slots.filter(slot => compatible({ material }, slot)).length < count);
  const repeated = new Set(mappings.map(mapping => mapping.slotId)).size !== mappings.length;
  const changed = mappings.some(mapping => {
    const slot = slots.find(item => item.id + 1 === mapping.slotId);
    return !compatible(file.tools.find(tool => tool.id === mapping.toolId), slot) || slot.color !== mapping.slotColor;
  });
  const complete = mappings.length === file.tools.length;
  const hasChannels = Boolean(printer) && !shortages.length && complete && !changed && !repeated;
  checks.push(hasChannels ? ['ok', 'Canais IFS selecionados e compatíveis.'] :
    changed ? ['issue', 'Um canal selecionado mudou. Reabra o preparo para carregar os canais atuais.'] :
    repeated ? ['issue', 'Selecione um canal diferente para cada filamento.'] :
    printer && shortages.length ? ['issue', `Faltam canais IFS carregados para ${shortages.map(([material]) => material).join(', ')}.`] :
    ['waiting', `${mappings.length} de ${file.tools.length} canais selecionados.`]);

  if (hasChannels) {
    const lowStock = [];
    const unknown = [];
    for (const mapping of mappings) {
      const tool = file.tools.find(item => item.id === mapping.toolId);
      const slot = slots.find(item => item.id + 1 === mapping.slotId);
      const saved = spoolFor(slot);
      const weight = tool.weight ?? (file.tools.length === 1 && file.weight > 0 ? file.weight : null);
      if (!saved || !Number.isFinite(weight)) unknown.push(`canal ${mapping.slotId}`);
      else if (saved.grams < weight) lowStock.push(`canal ${mapping.slotId} (${gramsText(saved.grams)} restantes, ${gramsText(weight)} estimados)`);
    }
    if (lowStock.length) checks.push(['issue', `Estoque estimado abaixo do necessário em ${lowStock.join(', ')}.`]);
    if (unknown.length) checks.push(['waiting', `Comparação de estoque indisponível para ${unknown.join(', ')}.`]);
    if (!lowStock.length && !unknown.length) checks.push(['ok', 'Estoque cadastrado cobre o consumo estimado.']);
  }

  const checklist = el('print-checks');
  const signature = JSON.stringify(checks);
  if (signature !== checklist.dataset.checks) {
    checklist.dataset.checks = signature;
    checklist.replaceChildren(...checks.map(([status, description]) => {
      const item = document.createElement('li');
      item.dataset.status = status;
      item.textContent = description;
      return item;
    }));
  }
  printStart.disabled = sendingPrint || printContext.loadingPreparation || printContext.sent || !ready || !hasChannels;
  printQueue.hidden = Boolean(queueId);
  printQueue.disabled = sendingPrint || printContext.sent || panel.queue.some(item => item.fileName === file.name);
}

function renderMappingOptions(file, printer) {
  const groups = file.tools.map(tool => {
    const group = document.createElement('fieldset');
    group.className = 'mapping-row';
    const caption = document.createElement('legend');
    caption.className = 'mapping-source';
    const estimate = Number.isFinite(tool.weight) ? ` · ${gramsText(tool.weight)} estimados` : '';
    caption.append(colorSwatch(tool.color), `Filamento ${tool.id + 1} · ${tool.material} (${tool.color})${estimate}`);
    const options = document.createElement('div');
    options.className = 'channel-options';
    for (const slot of printer.slots.filter(slot => compatible(tool, slot))) {
      const label = document.createElement('label');
      label.className = 'channel-option';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = `tool-${tool.id}`;
      input.dataset.toolId = tool.id;
      input.dataset.slotColor = slot.color;
      input.value = slot.id + 1;
      input.required = true;
      const description = document.createElement('span');
      const color = document.createElement('small');
      color.textContent = slot.color.toUpperCase();
      description.append(`Canal ${slot.id + 1}`, color);
      label.append(input, colorSwatch(slot.color), description);
      options.append(label);
    }
    group.append(caption);
    if (options.childElementCount) group.append(options);
    else {
      const unavailable = document.createElement('p');
      unavailable.textContent = 'Nenhum canal carregado com esse material.';
      group.append(unavailable);
    }
    return group;
  });
  el('print-mappings').replaceChildren(...groups);
}

async function preparePrint(file, queueId) {
  if (printDialog.open) return;
  const context = { file, queueId, printer: undefined, sent: false, loadingPreparation: true };
  printContext = context;
  put('print-file', file.name);
  renderPrintCost();
  put('print-message', '');
  el('print-leveling').checked = panel.preparation?.leveling ?? true;
  el('print-flow').checked = panel.preparation?.flow ?? false;
  el('print-preparation').disabled = true;
  el('print-mappings').replaceChildren();
  updatePrintPreflight();
  printDialog.showModal();
  refreshWorkspace().then(snapshot => {
    if (printContext !== context) return;
    const preparation = snapshot?.preparation ?? panel.preparation;
    el('print-leveling').checked = preparation?.leveling ?? true;
    el('print-flow').checked = preparation?.flow ?? false;
    el('print-preparation').disabled = false;
    context.loadingPreparation = false;
    updatePrintPreflight();
  });
  try {
    const printer = await read('/api/status');
    if (printContext !== context) return;
    context.printer = printer;
    renderMappingOptions(file, printer);
    updatePrintPreflight();
  } catch (error) {
    if (printContext === context) put('print-message', error.message);
  }
}

el('print-mappings').addEventListener('change', () => {
  put('print-message', '');
  updatePrintPreflight();
});
el('print-cancel').addEventListener('click', () => printDialog.close());
printDialog.addEventListener('close', () => { printContext = undefined; });
printDialog.addEventListener('cancel', event => { if (sendingPrint) event.preventDefault(); });
printQueue.addEventListener('click', async () => {
  if (!printContext || printQueue.disabled) return;
  sendingPrint = el('print-cancel').disabled = true;
  updatePrintPreflight();
  try {
    const { file } = printContext;
    const { queue } = await post('/api/queue', { action: 'add', fileName: file.name });
    printContext.queueId = queue.find(item => item.fileName === file.name)?.id;
    await refreshWorkspace();
    put('print-message', 'Arquivo adicionado à fila de impressão.');
  } catch (error) {
    put('print-message', error.message);
  } finally {
    sendingPrint = el('print-cancel').disabled = false;
    updatePrintPreflight();
  }
});
el('print-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!printContext || printStart.disabled) return;
  const { file, queueId } = printContext;
  sendingPrint = el('print-cancel').disabled = true;
  updatePrintPreflight();
  put('print-message', 'Enviando solicitação à impressora…');
  try {
    const result = await post('/api/print', {
      fileName: file.name, queueId, mappings: selectedMappings(),
      leveling: el('print-leveling').checked, flow: el('print-flow').checked,
    }, 18000);
    printContext.sent = true;
    put('print-message', result.warning ?? 'A AD5X aceitou o trabalho. Acompanhe o início no painel ou na tela da impressora.');
    refresh(true);
  } catch (error) {
    put('print-message', error.name === 'Error' ? error.message : 'Início sem confirmação. Confira a tela da impressora antes de tentar novamente.');
  } finally {
    sendingPrint = el('print-cancel').disabled = false;
    updatePrintPreflight();
  }
});

let timer;
let busy = false;
let connectionFailures = 0;
let filesAt = 0;
let updated;
let previewFile;
let panelRequest = 0;
let queueSignature;
let historySignature;
let historyLimit = 10;
let changingQueue = false;
const preview = el('job-preview');
preview.addEventListener('load', () => { preview.hidden = false; });
preview.addEventListener('error', () => { preview.hidden = true; });

function refreshPreview(file, manual) {
  if (!file) {
    preview.hidden = true;
    preview.removeAttribute('src');
  } else if (file !== previewFile || manual || preview.hidden) {
    preview.hidden = true;
    preview.src = `/api/thumbnail?t=${Date.now()}`;
  }
  previewFile = file;
}

const searchable = name => name.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('pt-BR');

function filterFiles() {
  const query = searchable(el('file-search').value.trim());
  const items = Array.from(el('files').children);
  if (!items.length) return;
  for (const item of items) item.hidden = !item.dataset.searchName.includes(query);
  put('files-message', items.every(item => item.hidden) ? 'Nenhum arquivo encontrado.' : '');
}

el('file-search').addEventListener('input', filterFiles);

el('file-upload-form').addEventListener('submit', event => {
  event.preventDefault();
  const input = el('file-upload-input');
  const button = el('file-upload-button');
  const file = input.files[0];
  if (!file || button.disabled) return;
  if (!/\.(3mf|gcode|gx)$/i.test(file.name) || !file.size || file.size > 250 * 1024 * 1024) {
    put('file-upload-message', 'Escolha um arquivo .3mf, .gcode ou .gx de até 250 MB.');
    return;
  }
  const progress = el('file-upload-progress');
  input.disabled = button.disabled = true;
  progress.value = 0;
  progress.hidden = false;
  put('file-upload-message', 'Preparando envio…');
  const request = new XMLHttpRequest();
  request.open('POST', `/api/files/upload?${new URLSearchParams({ name: file.name })}`);
  request.setRequestHeader('Content-Type', 'application/octet-stream');
  request.responseType = 'json';
  request.timeout = 305000;
  request.upload.addEventListener('progress', event => {
    if (event.lengthComputable) progress.value = 100 * event.loaded / event.total;
    put('file-upload-message', progress.value === 100 ? 'Aguardando confirmação da AD5X…' : 'Enviando arquivo…');
  });
  request.addEventListener('load', () => {
    if (request.status !== 200 || request.response?.ok !== true) {
      put('file-upload-message', request.response?.error ?? 'A impressora não confirmou o envio.');
      return;
    }
    input.value = '';
    put('file-upload-message', `${file.name} enviado. Escolha os canais do arquivo quando ele aparecer na lista.`);
    filesAt = 0;
    refresh(true);
  });
  for (const event of ['error', 'timeout', 'abort']) {
    request.addEventListener(event, () => put('file-upload-message', 'Envio interrompido. Confira a lista da AD5X antes de tentar novamente.'));
  }
  request.addEventListener('loadend', () => {
    progress.hidden = true;
    input.disabled = button.disabled = false;
  });
  request.send(file);
});

function renderFileCost(description) {
  const { label, amount, detail } = printCostView({ weight: Number(description.dataset.weight), time: Number(description.dataset.time) });
  description.querySelector('.file-cost').textContent = `${label} · ${amount}`;
  description.querySelector('.file-cost-detail').textContent = detail;
}

function renderFiles(files) {
  printerFiles = files;
  el('files').replaceChildren(...files.map(file => {
    const item = document.createElement('li');
    item.dataset.searchName = searchable(file.name);
    const media = document.createElement('div');
    media.className = 'file-media';
    const thumbnail = document.createElement('img');
    thumbnail.className = 'file-thumbnail';
    thumbnail.alt = '';
    thumbnail.loading = 'lazy';
    thumbnail.decoding = 'async';
    const placeholder = document.createElement('small');
    placeholder.textContent = 'Sem prévia';
    placeholder.hidden = true;
    thumbnail.addEventListener('error', () => { thumbnail.hidden = true; placeholder.hidden = false; });
    thumbnail.src = fileThumbnailUrl(file.name);
    media.append(thumbnail, placeholder);

    const description = document.createElement('div');
    description.className = 'file-details';
    description.dataset.weight = file.weight ?? '';
    description.dataset.time = file.time ?? '';
    const title = document.createElement('strong');
    title.textContent = file.name;
    const detail = document.createElement('small');
    detail.textContent = [file.time === null ? '' : time(file.time), file.weight === null ? '' : gramsText(file.weight)].filter(Boolean).join(' · ');
    const cost = document.createElement('small');
    cost.className = 'file-cost';
    const costDetail = document.createElement('small');
    costDetail.className = 'file-cost-detail';
    description.append(title, detail, cost, costDetail);
    renderFileCost(description);
    item.append(media, description);
    if (file.tools?.length) {
      const button = document.createElement('button');
      button.className = 'secondary-button';
      button.type = 'button';
      button.textContent = 'Selecionar canais';
      button.setAttribute('aria-label', `Selecionar canais: ${file.name}`);
      button.addEventListener('click', () => preparePrint(file));
      item.append(button);
    }
    return item;
  }));
  put('files-message', files.length ? '' : 'Nenhum arquivo recente informado.');
  filterFiles();
  renderCurrentCost();
}

function queueButton(label, description, handler) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary-button compact-button';
  button.textContent = label;
  button.setAttribute('aria-label', description);
  button.addEventListener('click', handler);
  return button;
}

async function handleQueue(item, action) {
  if (changingQueue) return;
  changingQueue = true;
  try {
    if (action === 'prepare') {
      put('queue-message', 'Consultando o arquivo na AD5X…');
      const files = await read('/api/files');
      const file = files.find(file => file.name === item.fileName && file.tools.length);
      if (!file) throw new Error('O arquivo não está mais disponível na AD5X. Envie-o novamente pelo Orca ou retire-o da fila.');
      put('queue-message', '');
      preparePrint(file, item.id);
    } else {
      await post('/api/queue', { id: item.id, action });
      await refreshWorkspace();
    }
  } catch (error) {
    put('queue-message', error.message);
  } finally {
    changingQueue = false;
  }
}

function renderQueue() {
  const signature = JSON.stringify(panel.queue);
  if (signature === queueSignature) return;
  queueSignature = signature;
  put('queue-message', panel.queue.length ? '' : 'Fila vazia.');
  el('queue-items').replaceChildren(...panel.queue.map((item, index) => {
    const row = document.createElement('li');
    const title = document.createElement('strong');
    const added = document.createElement('small');
    const actions = document.createElement('div');
    title.textContent = item.fileName;
    added.textContent = `Adicionado em ${dateText(item.addedAt)}`;
    actions.className = 'work-actions';
    actions.append(queueButton('Preparar', `Preparar ${item.fileName}`, () => handleQueue(item, 'prepare')));
    if (index > 0) actions.append(queueButton('Subir', `Subir ${item.fileName} na fila`, () => handleQueue(item, 'up')));
    if (index < panel.queue.length - 1) actions.append(queueButton('Descer', `Descer ${item.fileName} na fila`, () => handleQueue(item, 'down')));
    actions.append(queueButton('Retirar', `Retirar ${item.fileName} da fila`, () => handleQueue(item, 'remove')));
    row.append(title, added, actions);
    return row;
  }));
}

const filamentUsageLabels = {
  'unknown-weight': 'Peso do arquivo indisponível',
  unregistered: 'Saldo inicial não cadastrado',
  'spool-changed': 'Bobina ou saldo alterado durante a impressão',
};

function appendFilamentUsage(details, job) {
  if (!job.filamentUsage?.length) return;
  const heading = document.createElement('p');
  heading.className = 'panel-note';
  if (job.state !== 'completed') {
    heading.textContent = 'Confira o saldo do IFS após a interrupção da impressão.';
    details.append(heading);
    return;
  }
  heading.textContent = 'Baixa estimada no estoque IFS';
  const list = document.createElement('ul');
  list.className = 'job-events';
  for (const usage of job.filamentUsage) {
    const entry = document.createElement('li');
    const description = usage.status === 'applied'
      ? `${gramsText(usage.grams)} estimados · saldo de ${gramsText(usage.remaining)}`
      : filamentUsageLabels[usage.status] ?? 'Saldo para conferir';
    entry.textContent = `Canal ${usage.slotId} · ${description}`;
    list.append(entry);
  }
  details.append(heading, list);
}

function renderHistory() {
  const list = el('history-items');
  const jobs = panel.history.slice(0, historyLimit);
  const signature = JSON.stringify(jobs);
  el('history-more').hidden = jobs.length === panel.history.length;
  if (signature === historySignature) return;
  historySignature = signature;
  const opened = new Set(Array.from(list.querySelectorAll('details[open]'), item => item.dataset.id));
  put('history-message', jobs.length ? '' : 'As impressões acompanhadas pelo servidor aparecerão aqui.');
  list.replaceChildren(...jobs.map(job => {
    const row = document.createElement('li');
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    const name = document.createElement('strong');
    const result = document.createElement('small');
    name.textContent = job.file;
    result.textContent = [stateLabel(job.state), dateText(job.endedAt ?? job.updatedAt),
      Number.isFinite(job.progress) ? `${job.progress}%` : '', Number.isFinite(job.elapsed) ? time(job.elapsed) : ''].filter(Boolean).join(' · ');
    summary.append(name, result);
    details.dataset.id = job.id;
    details.open = opened.has(job.id);
    const events = document.createElement('ol');
    events.className = 'job-events';
    for (const event of job.events) {
      const entry = document.createElement('li');
      const when = document.createElement('time');
      when.dateTime = new Date(event.at).toISOString();
      when.textContent = dateText(event.at);
      entry.append(when, `${stateLabel(event.state)}${event.error ? ` · Código ${event.error}` : ''}`);
      events.append(entry);
    }
    details.append(summary, events);
    appendFilamentUsage(details, job);
    row.append(details);
    return row;
  }));
}

el('history-more').addEventListener('click', () => { historyLimit += 10; renderHistory(); });

async function refreshWorkspace(retryThumbnail = false) {
  const request = ++panelRequest;
  try {
    const next = await read('/api/panel');
    if (request !== panelRequest) return next;
    const priceChanged = next.filamentPriceCentsPerKg !== panel.filamentPriceCentsPerKg
      || next.energy?.centsPerKwh !== panel.energy?.centsPerKwh || next.energy?.watts !== panel.energy?.watts;
    panel = next;
    if (priceChanged) {
      el('files').querySelectorAll('.file-details').forEach(renderFileCost);
      renderPrintCost();
      renderCurrentCost();
    }
    renderQueue();
    renderHistory();
    renderLastJob(retryThumbnail);
    renderSlots();
    updatePrintPreflight();
    return next;
  } catch {
    if (request !== panelRequest) return;
    queueSignature = historySignature = undefined;
    put('queue-message', 'Não foi possível consultar a fila salva no servidor.');
    put('history-message', 'Não foi possível consultar o histórico salvo no servidor.');
  }
}

async function refresh(manual = false) {
  if (busy) return;
  busy = true;
  clearTimeout(timer);
  el('refresh').disabled = true;
  let nextRead = 5000;
  try {
    const data = await read('/api/status');
    connectionFailures = 0;
    if (!readyStates.has(data.state)) nextRead = 2000;
    const changedJob = data.canCancel && data.file !== printerReading?.file;
    const at = Date.now();
    const stateLabel = renderJobState(data);
    render(data);
    renderJobControls(data);
    renderAdjustments(data);
    renderFinish(data, at);
    renderCurrentCost(data);
    if (printContext) {
      if (!printContext.printer) renderMappingOptions(printContext.file, data);
      printContext.printer = data;
      updatePrintPreflight();
    }
    renderTemperatures(data, at);
    refreshPreview(data.file, manual);
    updated = new Date().toLocaleTimeString('pt-BR');
    el('connection').removeAttribute('data-error');
    put('connection', [`Conectada · ${stateLabel}`, data.error && `Código ${data.error}`, updated].filter(Boolean).join(' · '));
    if (manual || changedJob || Date.now() - filesAt >= 60000) {
      filesAt = Date.now();
      try {
        renderFiles(await read('/api/files'));
      } catch {
        el('files').replaceChildren();
        put('files-message', 'A lista de arquivos está indisponível.');
      }
    }
  } catch (error) {
    connectionFailures = Math.min(connectionFailures + 1, 4);
    nextRead = Math.min(5000 * (2 ** connectionFailures), 60000);
    renderJobState();
    renderIfs();
    renderJobControls();
    renderAdjustments();
    renderFinish();
    renderCurrentCost();
    if (printContext) {
      printContext.printer = undefined;
      updatePrintPreflight();
    }
    renderTemperatures();
    refreshPreview('');
    el('connection').setAttribute('data-error', '');
    const message = error.name === 'Error' ? error.message : 'O painel perdeu a conexão.';
    put('connection', updated ? `${message} Última leitura às ${updated}.` : message);
    if (!filesAt) put('files-message', 'Aguardando conexão com a impressora.');
  } finally {
    refreshWorkspace(manual);
    busy = false;
    el('refresh').disabled = false;
    timer = setTimeout(refresh, nextRead);
  }
}

renderSlots();
renderLastJob();
el('refresh').addEventListener('click', () => refresh(true));
refresh();
