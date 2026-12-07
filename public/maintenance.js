import { isCalibrating, stateLabel } from './printer-state.js';

const el = id => document.getElementById(id);
const put = (id, text) => { el(id).textContent = text; };
const refreshButton = el('refresh');
const lightButton = el('change-light');
const homeButton = el('home-axes');
const homeDialog = el('home-dialog');
const preparationFields = el('preparation-fields');
const preparationButton = el('save-preparation');
const priceInput = el('filament-price');
const priceButton = el('save-price');
const energyFields = el('energy-fields');
const energyRate = el('energy-rate');
const energyWatts = el('energy-watts');
const energyButton = el('save-energy');
let printer;
let refreshing = false;
let sending = false;
let timer;

try {
  const appearance = JSON.parse(localStorage.getItem('ad5x-appearance'));
  const system = matchMedia('(prefers-color-scheme: dark)');
  const applyTheme = () => {
    document.documentElement.dataset.theme = appearance?.theme === 'system' ? (system.matches ? 'dark' : 'light') : appearance?.theme ?? 'dark';
  };
  applyTheme();
  if (appearance?.theme === 'system') system.addEventListener('change', applyTheme);
  document.documentElement.dataset.accent = appearance?.accent ?? 'blue';
  document.documentElement.dataset.density = appearance?.density ?? 'comfortable';
} catch {}

async function request(path, body) {
  const response = await fetch(`/api/${path}`, {
    signal: AbortSignal.timeout(12000),
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function renderControls() {
  const light = printer?.light;
  const hasLight = typeof light === 'boolean';
  lightButton.disabled = sending || !hasLight;
  lightButton.textContent = hasLight ? (light ? 'Desligar luz' : 'Ligar luz') : 'Alterar luz';
  put('light-state', hasLight ? (light ? 'Ligada' : 'Desligada') : 'Estado da luz indisponível.');
  homeButton.disabled = sending || !printer?.canHome;
  put('home-state', !printer ? 'Estado da impressora indisponível.' : !printer.homeSupported
    ? 'O controle pela rede requer firmware AD5X 1.1.6 ou posterior.' : printer.canHome
      ? 'Move os eixos para a posição de referência.' : 'Aguarde a impressora ficar pronta.');
}

function renderReading(message) {
  const state = printer?.state.trim().toLowerCase();
  const calibrating = isCalibrating(state);
  el('connection').toggleAttribute('data-error', !printer || Boolean(printer.error));
  el('connection').toggleAttribute('data-calibrating', calibrating);
  el('calibration-activity').hidden = !calibrating;
  put('connection', printer ? [stateLabel(state), printer.error && `Código ${printer.error}`].filter(Boolean).join(' · ') : message);
  put('device', printer?.name || 'Flashforge AD5X');
  put('firmware', printer?.firmware || '—');
  for (const part of ['nozzle', 'bed']) {
    const value = printer?.[part];
    put(`${part}-temperature`, Number.isFinite(value) ? `${value.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} °C` : '—');
  }
  renderControls();
}

async function refresh() {
  if (refreshing) return;
  refreshing = refreshButton.disabled = true;
  clearTimeout(timer);
  try {
    printer = await request('status');
    renderReading();
  } catch (error) {
    printer = undefined;
    renderReading(error.message || 'O painel perdeu a conexão.');
  } finally {
    refreshing = refreshButton.disabled = false;
    timer = setTimeout(refresh, 5000);
  }
}

async function sendCommand(body) {
  if (sending) return;
  sending = true;
  renderControls();
  put('control-message', 'Enviando comando…');
  try {
    await request('maintenance', body);
    await refresh();
    const lightConfirmed = body.action === 'light' && printer?.light === body.on;
    put('control-message', lightConfirmed ? (body.on ? 'Luz ligada.' : 'Luz desligada.') : 'Comando recebido. Confira o resultado na AD5X.');
  } catch (error) {
    put('control-message', error.message);
  } finally {
    sending = false;
    renderControls();
  }
}

async function loadSettings() {
  try {
    const { preparation, filamentPriceCentsPerKg, energy } = await request('panel');
    el('default-leveling').checked = preparation.leveling;
    el('default-flow').checked = preparation.flow;
    preparationFields.disabled = preparationButton.disabled = false;
    priceInput.value = (filamentPriceCentsPerKg / 100).toFixed(2);
    priceInput.disabled = priceButton.disabled = false;
    energyRate.value = (energy.centsPerKwh / 100).toFixed(2);
    energyWatts.value = energy.watts;
    energyFields.disabled = energyButton.disabled = false;
  } catch (error) {
    put('preparation-message', error.message);
    put('price-message', error.message);
    put('energy-message', error.message);
  }
}

el('preparation-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (preparationButton.disabled) return;
  preparationFields.disabled = preparationButton.disabled = true;
  put('preparation-message', 'Salvando padrões…');
  try {
    await request('maintenance', { action: 'preparation', leveling: el('default-leveling').checked, flow: el('default-flow').checked });
    put('preparation-message', 'Padrões salvos para as próximas impressões.');
  } catch (error) {
    put('preparation-message', error.message);
  } finally {
    preparationFields.disabled = preparationButton.disabled = false;
  }
});

el('price-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (priceButton.disabled) return;
  const centsPerKg = Math.round(priceInput.valueAsNumber * 100);
  priceInput.disabled = priceButton.disabled = true;
  put('price-message', 'Salvando preço…');
  try {
    const { filamentPriceCentsPerKg } = await request('maintenance', { action: 'filament-price', centsPerKg });
    priceInput.value = (filamentPriceCentsPerKg / 100).toFixed(2);
    put('price-message', 'Preço salvo. Os custos das peças foram atualizados.');
  } catch (error) {
    put('price-message', error.message);
  } finally {
    priceInput.disabled = priceButton.disabled = false;
  }
});

el('energy-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (energyButton.disabled) return;
  const watts = energyWatts.valueAsNumber;
  const centsPerKwh = Math.round(energyRate.valueAsNumber * 100);
  energyFields.disabled = energyButton.disabled = true;
  put('energy-message', 'Salvando configuração de energia…');
  try {
    const { energy } = await request('maintenance', { action: 'energy', watts, centsPerKwh });
    energyRate.value = (energy.centsPerKwh / 100).toFixed(2);
    energyWatts.value = energy.watts;
    put('energy-message', 'Configuração de energia salva.');
  } catch (error) {
    put('energy-message', error.message);
  } finally {
    energyFields.disabled = energyButton.disabled = false;
  }
});

lightButton.addEventListener('click', () => {
  if (!lightButton.disabled) sendCommand({ action: 'light', on: !printer.light });
});
homeButton.addEventListener('click', () => {
  if (homeButton.disabled) return;
  homeDialog.returnValue = '';
  homeDialog.showModal();
});
homeDialog.addEventListener('close', () => {
  if (homeDialog.returnValue === 'home') sendCommand({ action: 'home', clearArea: true });
});
refreshButton.addEventListener('click', refresh);
loadSettings();
refresh();
