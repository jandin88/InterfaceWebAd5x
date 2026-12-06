const el = id => document.getElementById(id);
const put = (id, text) => { el(id).textContent = text; };
const missing = '—';
const states = new Map([
  ['ready', 'Pronta para imprimir'],
  ['idle', 'Em espera'],
  ['busy', 'Ocupada'],
  ['downloading', 'Recebendo arquivo'],
  ['heating', 'Preparando impressão · Aquecendo'],
  ['calibrate_doing', 'Calibrando'],
  ['printing', 'Imprimindo'],
  ['pausing', 'Pausando'],
  ['pause', 'Pausada'],
  ['paused', 'Pausada'],
  ['canceling', 'Interrompendo impressão'],
  ['cancel', 'Cancelada'],
  ['completed', 'Concluída'],
  ['error', 'Erro na impressora'],
]);
const activeStates = new Set(['printing', 'pause', 'paused', 'pausing', 'heating']);
const lastJobKey = 'ad5x-last-job';
const chartHistoryKey = 'ad5x-temperature-history';
const minute = 60 * 1000;
const chartHistoryLimit = 30 * minute;
const chartSampleLimit = 1800;
const samples = restoreTemperatureSamples();
const fileThumbnailUrl = name => `/api/file-thumbnail?${new URLSearchParams({ name })}`;
const lastJobThumbnail = el('last-job-thumbnail');
let lastJob;

try { lastJob = JSON.parse(localStorage.getItem(lastJobKey)); } catch {}
lastJobThumbnail.addEventListener('load', () => { lastJobThumbnail.hidden = false; });
lastJobThumbnail.addEventListener('error', () => { lastJobThumbnail.hidden = true; });

const appearanceOptions = {
  theme: ['dark', 'light', 'system', 'oled', 'ocean', 'forest', 'sand'],
  accent: ['blue', 'mint', 'amber', 'violet', 'rose'],
  density: ['comfortable', 'compact'],
  files: ['gallery', 'list'],
  chart: ['10', '5', '30'],
};
const configurablePanels = ['temperature-panel', 'filament-panel', 'last-job-panel', 'file-panel'];
const appearanceKey = 'ad5x-appearance';
const appearanceForm = el('appearance-form');
const systemDarkTheme = matchMedia('(prefers-color-scheme: dark)');
let chartMinutes = 10;

function applyTheme() {
  const theme = el('appearance-theme').value;
  document.documentElement.dataset.theme = theme === 'system' ? (systemDarkTheme.matches ? 'dark' : 'light') : theme;
}

function applyAppearance(saved) {
  for (const [name, options] of Object.entries(appearanceOptions)) {
    const value = options.includes(saved?.[name]) ? saved[name] : options[0];
    el(`appearance-${name}`).value = value;
    if (name !== 'theme' && name !== 'chart') document.documentElement.dataset[name] = value;
  }
  applyTheme();
  chartMinutes = Number(el('appearance-chart').value);
  for (const id of configurablePanels) {
    const visible = saved?.panels?.[id] !== false;
    el(`appearance-show-${id}`).checked = visible;
    el(id).hidden = !visible;
    const link = document.querySelector(`.dashboard-toolbar a[href="#${id}"]`);
    if (link) link.hidden = !visible;
  }
  renderTemperatures();
}

function saveAppearance() {
  const preferences = Object.fromEntries(Object.keys(appearanceOptions).map(name => [name, el(`appearance-${name}`).value]));
  preferences.panels = Object.fromEntries(configurablePanels.map(id => [id, el(`appearance-show-${id}`).checked]));
  applyAppearance(preferences);
  try { localStorage.setItem(appearanceKey, JSON.stringify(preferences)); } catch {}
}

try { applyAppearance(JSON.parse(localStorage.getItem(appearanceKey))); } catch { applyAppearance(); }
el('appearance-open').addEventListener('click', () => el('appearance-dialog').showModal());
el('appearance-reset').addEventListener('click', () => { applyAppearance(); saveAppearance(); });
appearanceForm.addEventListener('change', saveAppearance);
systemDarkTheme.addEventListener('change', () => {
  if (el('appearance-theme').value !== 'system') return;
  applyTheme();
  renderTemperatures();
});

function renderLastJob(data, at = Date.now(), retryThumbnail = false) {
  if (data?.file && activeStates.has(data.state)) {
    lastJob = { file: data.file, progress: data.progress, at, completed: false };
  } else if (data?.state === 'completed') {
    const file = data.file || lastJob?.file;
    if (file && (lastJob?.file !== file || !lastJob.completed)) {
      lastJob = { file, progress: 100, at, completed: true };
    }
  }
  if (!lastJob) return;

  try { localStorage.setItem(lastJobKey, JSON.stringify(lastJob)); } catch {}
  put('last-job-file', lastJob.file);
  const thumbnailUrl = fileThumbnailUrl(lastJob.file);
  if (lastJobThumbnail.getAttribute('src') !== thumbnailUrl || (retryThumbnail && lastJobThumbnail.hidden)) {
    lastJobThumbnail.hidden = true;
    lastJobThumbnail.src = thumbnailUrl;
  }
  const sameActiveJob = data?.file === lastJob.file && activeStates.has(data.state);
  put('last-job-state', lastJob.completed ? 'Concluída' : sameActiveJob ? states.get(data.state) : 'Conclusão não confirmada');
  const progress = lastJob.progress === null ? '' : ` · ${lastJob.progress}%`;
  put('last-job-reading', `Última leitura: ${new Date(lastJob.at).toLocaleString('pt-BR')}${progress}`);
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

function renderSlots(slots, activeSlot) {
  el('slots').replaceChildren(...Array.from({ length: 4 }, (_, id) => {
    const slot = slots.find(item => item.id === id);
    const item = document.createElement('li');
    const label = document.createElement('small');
    const active = id === activeSlot;
    item.toggleAttribute('data-active', active);
    label.textContent = `Canal ${id + 1}${active ? ' · Em uso' : ''}`;
    item.append(label);
    if (slot?.loaded && /^#[\da-f]{6}$/i.test(slot.color)) {
      item.style.setProperty('--slot-color', slot.color);
      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      swatch.style.backgroundColor = slot.color;
      item.append(swatch);
    }
    item.append(slot?.loaded === false ? 'Vazio' : slot?.material || (slot?.loaded ? 'Carregado' : missing));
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
  renderSlots(data?.slots ?? [], data?.activeSlot);
  const code = data?.error?.trim().toUpperCase() ?? '';
  const explanation = ifsErrorMessage(code);
  const message = explanation ? `${code} · ${explanation}` : data ? '' : 'Leitura do IFS indisponível.';
  const notice = el('ifs-message');
  notice.toggleAttribute('data-error', Boolean(explanation));
  if (notice.textContent !== message) notice.textContent = message;
}

function renderJobState(data) {
  const state = typeof data?.state === 'string' ? data.state.trim().toLowerCase() : '';
  const label = states.get(state) ?? (state ? `Estado: ${data.state.trim()}` : 'Estado da impressora indisponível');
  el('job-state').dataset.state = state;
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
let activeStopFile;
let confirmedStopFile;
let sendingStop = false;

function renderStop(data) {
  activeStopFile = data?.canCancel ? data.file : undefined;
  stopButton.hidden = !activeStopFile;
  stopButton.disabled = sendingStop;
}

stopButton.addEventListener('click', () => {
  if (!activeStopFile || sendingStop) return;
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
  sendingStop = stopButton.disabled = true;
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
    sendingStop = stopButton.disabled = false;
  }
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
  el('adjust-fields').disabled = !canAdjust || adjusting;
  renderAdjustmentValues();
  if (!adjusting && wasEnabled !== canAdjust) put('adjust-message', canAdjust ? '' : 'Disponível durante uma impressão sem erro ativo.');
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
let printFile;
let sendingPrint = false;

async function preparePrint(file) {
  if (printDialog.open) return;
  printFile = file;
  put('print-file', file.name);
  put('print-message', 'Consultando canais IFS…');
  el('print-code').value = '';
  el('print-leveling').checked = true;
  el('print-flow').checked = false;
  el('print-mappings').replaceChildren();
  el('print-start').disabled = true;
  printDialog.showModal();
  try {
    const printer = await read('/api/status');
    if (printFile !== file) return;
    if (!['ready', 'idle', 'completed'].includes(printer.state) || printer.error) {
      put('print-message', 'Aguarde a impressora ficar pronta para iniciar.');
      return;
    }
    const available = file.tools.map(tool => printer.slots.filter(slot =>
      slot.loaded && slot.material.toUpperCase() === tool.material.toUpperCase() && /^#[\da-f]{6}$/i.test(slot.color)));
    for (const [index, tool] of file.tools.entries()) {
      const label = document.createElement('label');
      label.className = 'print-field mapping-row';
      const caption = document.createElement('span');
      caption.className = 'mapping-source';
      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      swatch.style.backgroundColor = tool.color;
      caption.append(swatch, `Filamento ${tool.id + 1} · ${tool.material} (${tool.color})`);
      const select = document.createElement('select');
      select.required = true;
      select.dataset.toolId = tool.id;
      select.append(new Option('Selecione um canal', ''));
      for (const slot of available[index]) {
        select.append(new Option(`Canal ${slot.id + 1} · ${slot.material} (${slot.color})`, slot.id + 1));
      }
      const selected = document.createElement('span');
      selected.className = 'mapping-channel';
      selected.hidden = true;
      select.addEventListener('change', () => {
        const slot = available[index].find(item => item.id + 1 === Number(select.value));
        selected.hidden = !slot;
        if (!slot) return;
        const channelSwatch = document.createElement('span');
        channelSwatch.className = 'swatch';
        channelSwatch.style.backgroundColor = slot.color;
        selected.replaceChildren(channelSwatch, `Cor carregada no canal ${slot.id + 1}`);
      });
      label.append(caption, select, selected);
      el('print-mappings').append(label);
    }
    const shortage = available.some(slots => slots.length === 0);
    put('print-message', shortage ? 'Há filamentos sem um canal IFS carregado e compatível.' : 'Confira se a mesa está livre antes de iniciar.');
    el('print-start').disabled = shortage;
  } catch (error) {
    if (printFile === file) put('print-message', error.message);
  }
}

el('print-cancel').addEventListener('click', () => printDialog.close());
printDialog.addEventListener('close', () => { printFile = undefined; el('print-code').value = ''; });
printDialog.addEventListener('cancel', event => { if (sendingPrint) event.preventDefault(); });
el('print-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!printFile || sendingPrint) return;
  const mappings = Array.from(el('print-mappings').querySelectorAll('select'), select => ({
    toolId: Number(select.dataset.toolId), slotId: Number(select.value),
  }));
  if (new Set(mappings.map(mapping => mapping.slotId)).size !== mappings.length) {
    put('print-message', 'Selecione um canal diferente para cada filamento.');
    return;
  }
  sendingPrint = el('print-start').disabled = el('print-cancel').disabled = true;
  const code = el('print-code').value;
  el('print-code').value = '';
  put('print-message', 'Enviando solicitação à impressora…');
  try {
    await read('/api/print', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(18000),
      body: JSON.stringify({ fileName: printFile.name, code, mappings,
        leveling: el('print-leveling').checked, flow: el('print-flow').checked }),
    });
    put('print-message', 'A AD5X aceitou o trabalho. Acompanhe o início na página ou na tela da impressora.');
    refresh(true);
  } catch (error) {
    put('print-message', error.name === 'Error' ? error.message : 'Início sem confirmação. Confira a tela da impressora antes de tentar novamente.');
    el('print-start').disabled = false;
  } finally {
    sendingPrint = el('print-cancel').disabled = false;
  }
});

let timer;
let busy = false;
let filesAt = 0;
let updated;
let previewFile;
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

function renderFiles(files) {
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
    const title = document.createElement('strong');
    title.textContent = file.name;
    const detail = document.createElement('small');
    detail.textContent = [file.time === null ? '' : time(file.time), file.weight === null ? '' : `${file.weight.toLocaleString('pt-BR')} g`].filter(Boolean).join(' · ');
    description.append(title, detail);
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
}

async function refresh(manual = false) {
  if (busy) return;
  busy = true;
  clearTimeout(timer);
  el('refresh').disabled = true;
  try {
    const data = await read('/api/status');
    const at = Date.now();
    const stateLabel = renderJobState(data);
    render(data);
    renderStop(data);
    renderAdjustments(data);
    renderFinish(data, at);
    renderLastJob(data, at, manual || el('connection').hasAttribute('data-error'));
    renderTemperatures(data, at);
    refreshPreview(data.file, manual);
    updated = new Date().toLocaleTimeString('pt-BR');
    el('connection').removeAttribute('data-error');
    put('connection', [`Conectada · ${stateLabel}`, data.error && `Código ${data.error}`, updated].filter(Boolean).join(' · '));
    if (manual || Date.now() - filesAt >= 60000) {
      filesAt = Date.now();
      try {
        renderFiles(await read('/api/files'));
      } catch {
        el('files').replaceChildren();
        put('files-message', 'A lista de arquivos está indisponível.');
      }
    }
  } catch (error) {
    renderJobState();
    renderIfs();
    renderStop();
    renderAdjustments();
    renderFinish();
    renderLastJob();
    renderTemperatures();
    refreshPreview('');
    el('connection').setAttribute('data-error', '');
    const message = error.name === 'Error' ? error.message : 'O painel perdeu a conexão.';
    put('connection', updated ? `${message} Última leitura às ${updated}.` : message);
    if (!filesAt) put('files-message', 'Aguardando conexão com a impressora.');
  } finally {
    busy = false;
    el('refresh').disabled = false;
    timer = setTimeout(refresh, 5000);
  }
}

renderSlots([]);
renderLastJob();
el('refresh').addEventListener('click', () => refresh(true));
refresh();
