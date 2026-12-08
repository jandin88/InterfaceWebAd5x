import { initializePalette } from './appearance-palette.js';

const byId = id => document.getElementById(id);
const route = '/api/tools/mesh';
const word = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 });
const mm = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const signed = new Intl.NumberFormat('pt-BR', { signDisplay: 'exceptZero', minimumFractionDigits: 3, maximumFractionDigits: 3 });
const date = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const spectrumNumber = new Intl.NumberFormat('pt-BR', { notation: 'scientific', maximumFractionDigits: 2 });
const sources = { ssh: 'SSH', file: 'Arquivo', moonraker: 'Moonraker' };
const seriesNames = { psd_x: 'Componente X', psd_y: 'Componente Y', psd_z: 'Componente Z', psd_xyz: 'Total XYZ' };
const macros = {
  level: { label: 'Nivelar toda a mesa', fields: ['bed', 'nozzle'],
    description: 'Aquece a mesa e o bico, limpa o bico e mede a mesa. A malha “painel” fica disponível na sessão do Klipper.' },
  pidBed: { label: 'Calibrar PID da mesa', fields: ['bed'],
    description: 'O firmware aquece a mesa, grava a sintonia e pode reiniciar o Klipper.' },
  pidNozzle: { label: 'Calibrar PID do bico', fields: ['nozzle', 'fan'],
    description: 'O firmware aquece o bico com a ventilação escolhida, grava a sintonia e pode reiniciar o Klipper.' },
  vibration: { label: 'Calibrar vibração (Input Shaper)', fields: ['axis'],
    description: 'A impressora move os eixos escolhidos e gera arquivos de calibração no mod_data do Z-Mod.' },
  loadProfile: { label: 'Carregar perfil de malha', fields: ['profile'],
    description: 'Ativa o perfil existente no Klipper. A tela original da AD5X pode carregar outro perfil ao iniciar uma impressão.' },
  saveProfile: { label: 'Criar perfil para a sessão do Klipper', fields: ['new-profile'],
    description: 'Copia a malha ativa para um novo perfil em memória, disponível até o Klipper reiniciar.' },
};

const elements = {
  current: byId('mesh-current'), reference: byId('mesh-reference'), maps: byId('mesh-maps'),
  display: byId('shaper-display'), series: byId('shaper-series'),
  moonSelection: byId('mesh-moonraker-selection'), macro: byId('macro-selection'),
  confirm: byId('macro-confirm'), refresh: byId('mesh-refresh'),
};
let state;
let running = false;
let pendingMacro;
let meshOptions = new Map();

initializePalette();

function node(tag, className, content) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

function setOptions(select, options, preference = select.value) {
  select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  if (options.some(([value]) => value === preference)) select.value = preference;
}

function setMessage(id, content = '', error = false) {
  const message = byId(id);
  message.textContent = content;
  message.toggleAttribute('data-error', error);
}

function bounds(points) {
  const heights = points.flat();
  return [Math.min(...heights), Math.max(...heights)];
}

function compatible(left, right) {
  return left.points.length === right.points.length && left.points[0].length === right.points[0].length
    && left.min.every((value, index) => Math.abs(value - right.min[index]) < 0.000001)
    && left.max.every((value, index) => Math.abs(value - right.max[index]) < 0.000001);
}

function coordinates(mesh, axis, index, count) {
  return mesh.min[axis] + index * (mesh.max[axis] - mesh.min[axis]) / (count - 1);
}

function heatColor(value, low, high) {
  const ratio = low === high ? 0.5 : (value - low) / (high - low);
  const stops = [[37, 77, 144], [218, 235, 239], [152, 57, 38]];
  const start = ratio < 0.5 ? stops[0] : stops[1];
  const end = ratio < 0.5 ? stops[1] : stops[2];
  const fraction = ratio < 0.5 ? ratio * 2 : (ratio - 0.5) * 2;
  const color = start.map((channel, index) => Math.round(channel + (end[index] - channel) * fraction));
  const light = color.map(channel => {
    const scaled = channel / 255;
    return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  });
  return { background: `rgb(${color.join(' ')})`, color: 0.2126 * light[0] + 0.7152 * light[1] + 0.0722 * light[2] > 0.179 ? '#101722' : '#fff' };
}

function metric(label, value) {
  const item = node('div');
  item.append(node('dt', '', label), node('dd', '', `${mm.format(value)} mm`));
  return item;
}

function tableCell(tag, content, scope) {
  const cell = node(tag, '', content);
  if (scope) cell.scope = scope;
  return cell;
}

function meshCard(mesh, name, range, difference = false) {
  const card = node('article', 'mesh-card');
  if (difference) card.classList.add('mesh-difference');
  card.append(node('h3', '', name));
  const [low, high] = bounds(mesh.points);
  const stats = node('dl', 'mesh-stats');
  stats.append(metric('Mais baixo', low), metric('Mais alto', high), metric('Variação', high - low));
  card.append(stats);

  const columns = mesh.points[0].length;
  const rows = mesh.points.length;
  const table = node('table', 'mesh-heat');
  const caption = node('caption', 'mesh-visually-hidden', `${name}. Coordenadas X, Y e alturas em milímetros.`);
  table.append(caption);
  const heading = table.createTHead().insertRow();
  heading.append(tableCell('td', 'Y ↑ / X →'));
  for (let x = 0; x < columns; x++) heading.append(tableCell('th', word.format(coordinates(mesh, 0, x, columns)), 'col'));
  const body = table.createTBody();
  const format = difference ? signed : mm;
  for (let y = rows - 1; y >= 0; y--) {
    const row = body.insertRow();
    row.append(tableCell('th', word.format(coordinates(mesh, 1, y, rows)), 'row'));
    for (const z of mesh.points[y]) {
      const cell = tableCell('td', format.format(z));
      const { background, color } = heatColor(z, ...range);
      cell.style.backgroundColor = background;
      cell.style.color = color;
      row.append(cell);
    }
  }
  const scroll = node('div', 'mesh-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('role', 'region');
  scroll.setAttribute('aria-label', name);
  scroll.append(table);
  const colorScale = node('div', 'mesh-scale');
  colorScale.append(node('span', '', `${format.format(range[0])} mm`), node('span', 'mesh-gradient'),
    node('span', '', `${format.format(range[1])} mm`));
  if (range[0] === range[1]) colorScale.classList.add('mesh-flat-scale');
  const savedDate = mesh.savedAt ? ` · Guardada em ${date.format(new Date(mesh.savedAt))}` : '';
  const measured = mesh.measuredAt ? ` · Medida em ${date.format(new Date(mesh.measuredAt))}` : '';
  const detail = difference ? 'Diferença de altura: malha selecionada menos referência, ponto a ponto.'
    : `${columns} × ${rows} pontos · ${sources[mesh.source] ?? 'Klipper'}${savedDate}${measured}`;
  card.append(scroll, colorScale, node('p', 'panel-note', detail));
  return card;
}

function renderMaps() {
  const current = meshOptions.get(elements.current.value);
  const reference = meshOptions.get(elements.reference.value);
  byId('mesh-empty').hidden = Boolean(current);
  byId('mesh-view').hidden = !current;
  elements.maps.replaceChildren();
  setMessage('mesh-comparison-note');
  if (!current) return;
  if (!reference || current === reference) {
    elements.maps.append(meshCard(current, current.name, bounds(current.points)));
    if (reference) setMessage('mesh-comparison-note', 'Escolha outra malha para comparar.');
    return;
  }
  if (!compatible(current, reference)) {
    elements.maps.append(meshCard(current, current.name, bounds(current.points)),
      meshCard(reference, reference.name, bounds(reference.points)));
    setMessage('mesh-comparison-note', 'As malhas têm dimensões ou limites X/Y diferentes. A diferença ponto a ponto requer a mesma grade.');
    return;
  }
  const range = bounds([...current.points, ...reference.points]);
  const points = current.points.map((row, y) => row.map((z, x) => z - reference.points[y][x]));
  const amplitude = Math.max(...bounds(points).map(Math.abs));
  elements.maps.append(meshCard(current, current.name, range), meshCard(reference, `${reference.name} · Referência`, range),
    meshCard({ ...current, points }, 'Diferença de altura', [-amplitude, amplitude], true));
}

function renderMeshSources(preferredId) {
  const { snapshots, ssh, moonraker } = state;
  meshOptions = new Map(snapshots.map(mesh => [mesh.id, mesh]));
  if (moonraker.active) meshOptions.set('active', { ...moonraker.active, source: 'moonraker' });
  for (const mesh of moonraker.profiles) meshOptions.set(`profile:${mesh.name}`, { ...mesh, source: 'moonraker' });
  const options = [...meshOptions].map(([id, mesh]) => {
    if (id === 'active') return [id, `${mesh.name} · Ativa no Klipper`];
    if (!mesh.savedAt) return [id, `${mesh.name} · Perfil do Klipper`];
    return [id, `${mesh.name} · ${date.format(new Date(mesh.measuredAt ?? mesh.savedAt))}`];
  });
  setOptions(elements.current, options, preferredId ?? (elements.current.value || (moonraker.active ? 'active' : '')));
  setOptions(elements.reference, [['', 'Nenhuma'], ...options]);
  elements.reference.disabled = options.length < 2;
  const remote = options.filter(([id]) => id === 'active' || id.startsWith('profile:'));
  setOptions(elements.moonSelection, remote);
  byId('mesh-moonraker-source').hidden = !remote.length;
  byId('mesh-ssh').hidden = !ssh.mesh;
  byId('mesh-direct').hidden = !ssh.mesh && !moonraker.enabled;
  const directState = remote.length ? 'Leituras recebidas do Moonraker. Selecione uma malha para guardar no histórico.'
    : ssh.mesh ? 'O painel pode procurar a malha salva na AD5X via SSH.'
    : moonraker.available ? 'O Moonraker respondeu, mas ainda não tem uma malha disponível.'
    : 'O painel não conseguiu acessar o Moonraker configurado.';
  setMessage('mesh-direct-state', directState);
  byId('shaper-ssh').hidden = !ssh.shaperAxes.length;
  for (const axis of ['x', 'y']) byId(`shaper-sync-${axis}`).hidden = !ssh.shaperAxes.includes(axis);
  renderMaps();
}

function svgElement(tag, attributes, caption) {
  const result = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [attribute, value] of Object.entries(attributes)) result.setAttribute(attribute, value);
  if (caption) result.textContent = caption;
  return result;
}

function spectrumGraph(series, measurement) {
  const column = measurement.columns.indexOf(series) + 1;
  const rows = measurement.rows;
  const firstFreq = rows[0][0];
  const lastFreq = rows.at(-1)[0];
  const peak = rows.reduce((best, row) => row[column] > best[column] ? row : best);
  const max = peak[column] || 1;
  const x = freq => 88 + 494 * (freq - firstFreq) / (lastFreq - firstFreq);
  const y = power => 204 - 172 * power / max;
  const graph = svgElement('svg', { viewBox: '0 0 604 250', role: 'img', 'aria-labelledby': 'spectrum-title' });
  graph.append(svgElement('title', { id: 'spectrum-title' },
    `${seriesNames[series]}. Espectro entre ${word.format(firstFreq)} e ${word.format(lastFreq)} hertz.`));
  for (let tick = 0; tick <= 4; tick++) {
    const power = max * tick / 4;
    const freq = firstFreq + (lastFreq - firstFreq) * tick / 4;
    graph.append(svgElement('line', { x1: x(freq), y1: 32, x2: x(freq), y2: y(0), class: 'shaper-gridline' }),
      svgElement('line', { x1: x(firstFreq), y1: y(power), x2: x(lastFreq), y2: y(power), class: 'shaper-gridline' }),
      svgElement('text', { x: x(freq), y: 223, 'text-anchor': 'middle' }, word.format(freq)),
      svgElement('text', { x: 78, y: y(power) + 4, 'text-anchor': 'end' }, power ? spectrumNumber.format(power) : '0'));
  }
  const points = rows.map(row => `${x(row[0]).toFixed(2)},${y(row[column]).toFixed(2)}`).join(' ');
  graph.append(svgElement('polygon', { points: `${x(firstFreq)},204 ${points} ${x(lastFreq)},204`, class: 'shaper-area' }),
    svgElement('polyline', { points, class: 'shaper-trace' }),
    svgElement('circle', { cx: x(peak[0]), cy: y(peak[column]), r: 4, class: 'shaper-marker' }),
    svgElement('text', { x: 88, y: 17 }, 'PSD'),
    svgElement('text', { x: 335, y: 244, 'text-anchor': 'middle' }, 'Frequência (Hz)'));
  byId('shaper-plot').replaceChildren(graph);
  const summary = peak[column] ? `${word.format(peak[0])} Hz` : 'Sem pico';
  const detail = peak[column] ? `Pico · PSD ${spectrumNumber.format(peak[column])}` : 'PSD zero em todas as frequências';
  byId('shaper-peak').replaceChildren(node('strong', '', summary), node('span', '', detail));
}

function renderSpectrum(preferredAxis, selectSeries = true) {
  const axes = Object.keys(state.shaper).map(axis => [axis, axis.toUpperCase()]);
  setOptions(elements.display, axes, preferredAxis ?? elements.display.value);
  elements.display.disabled = !axes.length;
  const measurement = state.shaper[elements.display.value];
  byId('shaper-chart').hidden = !measurement;
  if (!measurement) return;
  if (selectSeries) {
    const options = measurement.columns.map(column => [column, seriesNames[column]]);
    const first = measurement.columns.includes('psd_xyz') ? 'psd_xyz' : options[0][0];
    const selected = measurement.columns.includes(elements.series.value) ? elements.series.value : first;
    setOptions(elements.series, options, selected);
  }
  spectrumGraph(elements.series.value, measurement);
  byId('shaper-origin').textContent = `${measurement.name} · ${sources[measurement.source]}
    · Guardado em ${date.format(new Date(measurement.savedAt))}`;
}

function renderMacroForm() {
  const { moonraker } = state;
  byId('moonraker-controls').hidden = !moonraker.enabled;
  if (!moonraker.enabled) return;
  const profileNames = moonraker.loadableProfiles ?? [];
  const choices = moonraker.macros.filter(id => (id !== 'loadProfile' || profileNames.length)
    && (id !== 'saveProfile' || moonraker.active)).map(id => [id, macros[id].label]);
  setOptions(elements.macro, choices);
  setOptions(byId('macro-profile'), profileNames.map(name => [name, name]));
  const chosen = macros[elements.macro.value];
  byId('macro-form').hidden = !chosen;
  for (const field of ['nozzle', 'bed', 'fan', 'axis', 'profile', 'new-profile']) {
    const present = chosen?.fields.includes(field) ?? false;
    byId(`macro-${field}-field`).hidden = !present;
    byId(`macro-${field}`).disabled = !present || running;
  }
  byId('macro-description').textContent = chosen?.description ?? '';
  elements.macro.disabled = running;
  byId('macro-run').disabled = running || !moonraker.canRun;
  const reason = !moonraker.available ? 'Moonraker indisponível. Confira a conexão da impressora.'
    : moonraker.busy ? 'Uma operação já está em andamento.'
    : !moonraker.canRun ? 'A impressora precisa estar pronta e livre para executar uma macro.'
    : !chosen ? 'O firmware ativo não anunciou macros compatíveis.' : '';
  byId('macro-state').textContent = reason;
  byId('macro-state').hidden = !reason;
}

async function refresh(meshId, axis) {
  try {
    const response = await fetch(route, { cache: 'no-store' });
    if (!response.ok) throw new Error('Dados indisponíveis.');
    state = await response.json();
    renderMeshSources(meshId);
    renderSpectrum(axis);
    renderMacroForm();
    const { ssh, moonraker } = state;
    const available = [];
    if (ssh.mesh || ssh.shaperAxes.length) available.push('SSH configurado');
    if (moonraker.enabled) available.push(moonraker.available ? 'Moonraker conectado' : 'Moonraker indisponível');
    const hasReadings = state.snapshots.length || Object.keys(state.shaper).length;
    setMessage('connection', available.join(' · ') || (hasReadings ? 'Leituras salvas' : 'Sem leituras da mesa'));
  } catch {
    setMessage('connection', 'Não foi possível carregar as leituras do painel.', true);
    setMessage('mesh-direct-state', 'Não foi possível consultar as fontes de leitura.', true);
  }
}

async function perform(input, messageId, progress, success, chooseAxis) {
  if (running) return;
  running = true;
  elements.refresh.disabled = true;
  const actions = document.querySelectorAll('#mesh-sync, #mesh-moonraker-source button, #shaper-ssh button');
  for (const button of actions) button.disabled = true;
  if (state) renderMacroForm();
  setMessage(messageId, progress);
  try {
    const response = await fetch(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Não foi possível concluir a operação.');
    setMessage(messageId, success);
    await refresh(result.ids?.[0], chooseAxis);
  } catch (error) {
    setMessage(messageId, error.message || 'Não foi possível concluir a operação.', true);
    if (input.action === 'runMacro') await refresh();
  } finally {
    running = false;
    elements.refresh.disabled = false;
    for (const button of actions) button.disabled = false;
    if (state) renderMacroForm();
  }
}

elements.refresh.addEventListener('click', async () => {
  elements.refresh.disabled = true;
  await refresh();
  elements.refresh.disabled = running;
});
elements.current.addEventListener('change', renderMaps);
elements.reference.addEventListener('change', renderMaps);
elements.display.addEventListener('change', () => renderSpectrum());
elements.series.addEventListener('change', () => renderSpectrum(undefined, false));
elements.macro.addEventListener('change', renderMacroForm);

byId('mesh-sync').addEventListener('click', () => perform({ action: 'syncMesh' }, 'mesh-message', 'Lendo printer.cfg…', 'Malhas guardadas.'));
byId('mesh-moonraker-source').addEventListener('submit', event => {
  event.preventDefault();
  const id = elements.moonSelection.value;
  const profile = id.startsWith('profile:') ? id.slice('profile:'.length) : undefined;
  perform({ action: 'saveMoonrakerMesh', profile }, 'mesh-message', 'Lendo malha do Klipper…', 'Malha guardada.');
});
for (const axis of ['x', 'y']) {
  byId(`shaper-sync-${axis}`).addEventListener('click', () => perform({ action: 'syncShaper', axis }, 'shaper-message',
    `Lendo espectro do eixo ${axis.toUpperCase()}…`, 'Espectro guardado.', axis));
}

byId('macro-form').addEventListener('submit', event => {
  event.preventDefault();
  const macro = elements.macro.value;
  if (running || !state.moonraker.canRun || !macros[macro]) return;
  pendingMacro = { action: 'runMacro', macro,
    nozzle: byId('macro-nozzle').valueAsNumber, bed: byId('macro-bed').valueAsNumber, fan: byId('macro-fan').valueAsNumber,
    axis: byId('macro-axis').value, profile: byId(macro === 'saveProfile' ? 'macro-new-profile' : 'macro-profile').value };
  const { fields, label, description } = macros[macro];
  const values = [];
  if (fields.includes('nozzle')) values.push(`bico ${pendingMacro.nozzle} °C`);
  if (fields.includes('bed')) values.push(`mesa ${pendingMacro.bed} °C`);
  if (fields.includes('fan')) values.push(`ventoinha ${pendingMacro.fan}%`);
  if (fields.includes('axis')) values.push(`eixo ${pendingMacro.axis === 'both' ? 'X e Y' : pendingMacro.axis.toUpperCase()}`);
  if (fields.some(field => field.includes('profile'))) values.push(`perfil ${pendingMacro.profile}`);
  byId('macro-confirm-title').textContent = label;
  byId('macro-confirm-note').textContent = `${description} ${values.join(' · ')}.${['level', 'vibration'].includes(macro)
    ? ' Mantenha as mãos e objetos fora da área de movimento.' : ''}`;
  elements.confirm.returnValue = '';
  elements.confirm.showModal();
});
elements.confirm.addEventListener('close', () => {
  if (elements.confirm.returnValue === 'confirm' && pendingMacro) {
    perform(pendingMacro, 'macro-message', 'Operação solicitada. Acompanhe o andamento na AD5X.', 'Moonraker confirmou a conclusão.');
  }
  pendingMacro = undefined;
});

refresh();
