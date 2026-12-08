import { initializePalette } from './appearance-palette.js';

initializePalette();

const base = '/api/tools/ssh';
const byId = id => document.getElementById(id);
const sizeFormat = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const scopeLabels = { printer: 'Memória da AD5X', usb: 'USB', system: 'Sistema' };
const actions = {
  rename: { title: 'Renomear arquivo', label: 'Renomear' },
  remove: { title: 'Excluir arquivo', label: 'Excluir' },
  reboot: { title: 'Reiniciar a AD5X', label: 'Reiniciar' },
};
const dialog = byId('ssh-confirm');
const confirmation = byId('ssh-confirmation');
const newName = byId('ssh-new-name');
const scopeSelect = byId('ssh-scope');
let settings;
let pendingCommand;
let sending = false;
let fileRequest = 0;

function show(id, visible) {
  byId(id).hidden = !visible;
}

function message(id, text = '') {
  byId(id).textContent = text;
}

function formatBytes(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${sizeFormat.format(bytes)} ${units[unit]}`;
}

async function request(path, options = {}) {
  const response = await fetch(`${base}${path}`, { cache: 'no-store', ...options });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'A operação não foi confirmada.');
  return data;
}

function newButton(label, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary-button';
  button.textContent = label;
  button.addEventListener('click', action);
  return button;
}

function confirmCommand(action, scope, name) {
  const expected = action === 'reboot' ? 'REINICIAR' : name;
  pendingCommand = { action, scope, name, expected };
  message(action === 'reboot' ? 'ssh-control-status' : 'ssh-file-operation');
  byId('ssh-form').reset();
  confirmation.setCustomValidity('');
  const renaming = action === 'rename';
  newName.required = renaming;
  newName.disabled = !renaming;
  newName.value = name ?? '';
  show('ssh-new-name-field', renaming);
  message('ssh-confirm-heading', actions[action].title);
  message('ssh-confirm-instructions', action === 'reboot'
    ? 'Digite REINICIAR para confirmar o reinício da impressora.'
    : `Digite o nome atual, ${name}, para confirmar.`);
  message('ssh-command-status');
  message('ssh-submit', actions[action].label);
  dialog.showModal();
  const focus = renaming ? newName : confirmation;
  focus.focus();
  if (renaming) focus.select();
}

function fileRow(file, scope) {
  const row = document.createElement('li');
  const title = document.createElement('strong');
  title.textContent = file.name;
  const size = document.createElement('small');
  size.textContent = formatBytes(file.size);
  const controls = document.createElement('div');
  controls.className = 'ssh-actions';
  const download = document.createElement('a');
  download.className = 'ssh-link';
  download.href = `${base}/download?${new URLSearchParams({ scope, name: file.name })}`;
  download.download = file.name;
  download.textContent = 'Baixar';
  download.setAttribute('aria-label', `Baixar ${file.name}`);
  controls.append(download);
  if (settings.writeEnabled) {
    for (const action of ['rename', 'remove']) {
      const button = newButton(actions[action].label, () => confirmCommand(action, scope, file.name));
      button.setAttribute('aria-label', `${actions[action].label} ${file.name}`);
      controls.append(button);
    }
  }
  row.append(title, size, controls);
  return row;
}

async function readFiles() {
  const current = ++fileRequest;
  const scope = scopeSelect.value;
  const list = byId('ssh-file-list');
  list.replaceChildren();
  if (!scope) return message('ssh-file-status', 'Nenhum armazenamento configurado.');
  message('ssh-file-status', 'Consultando arquivos de impressão…');
  try {
    const data = await request(`/files?${new URLSearchParams({ scope })}`);
    if (current !== fileRequest) return;
    list.replaceChildren(...data.files.map(file => fileRow(file, scope)));
    const count = data.files.length;
    message('ssh-file-status', data.truncated
      ? `${count} arquivos exibidos. Há mais arquivos no armazenamento.`
      : `${count} ${count === 1 ? 'arquivo encontrado' : 'arquivos encontrados'}.`);
  } catch (error) {
    if (current === fileRequest) message('ssh-file-status', error.message);
  }
}

async function readDiagnostics() {
  const list = byId('ssh-disk-list');
  message('ssh-disk-status', 'Consultando o espaço em disco…');
  list.replaceChildren();
  try {
    const data = await request('/diagnostics');
    const fields = data.storage.map(({ scope, totalBytes, availableBytes }) => {
      const row = document.createElement('div');
      const term = document.createElement('dt');
      const reading = document.createElement('dd');
      term.textContent = scopeLabels[scope];
      reading.textContent = `${formatBytes(availableBytes)} livres de ${formatBytes(totalBytes)}`;
      row.append(term, reading);
      return row;
    });
    list.replaceChildren(...fields);
    message('ssh-disk-status');
  } catch (error) {
    message('ssh-disk-status', error.message);
  }
}

async function refresh() {
  byId('refresh-tools').disabled = true;
  try {
    settings = await request('/status');
    show('ssh-disabled', !settings.enabled);
    show('ssh-files', settings.enabled);
    show('ssh-diagnostics', settings.enabled);
    show('ssh-support', settings.logAvailable || settings.backupAvailable);
    show('read-log', settings.logAvailable);
    show('download-config', settings.backupAvailable);
    show('ssh-control', settings.writeEnabled);
    message('ssh-status', settings.enabled ? 'Acesso SSH configurado' : 'Acesso SSH desativado');
    if (!settings.enabled) return;
    const scope = scopeSelect.value;
    const options = ['printer', 'usb'].filter(key => settings.scopes[key]).map(key => new Option(scopeLabels[key], key));
    scopeSelect.replaceChildren(...options);
    if (settings.scopes[scope]) scopeSelect.value = scope;
    show('ssh-scope-field', options.length > 0);
    await Promise.all([readFiles(), readDiagnostics()]);
  } catch (error) {
    message('ssh-status', error.message);
  } finally {
    byId('refresh-tools').disabled = false;
  }
}

async function readLog() {
  const button = byId('read-log');
  button.disabled = true;
  show('ssh-log', false);
  message('ssh-log-status', 'Consultando o registro recente…');
  try {
    const { text } = await request('/log');
    message('ssh-log', text);
    show('ssh-log', Boolean(text));
    message('ssh-log-status', text ? '' : 'O registro está vazio.');
  } catch (error) {
    message('ssh-log-status', error.message);
  } finally {
    button.disabled = false;
  }
}

async function submit(event) {
  event.preventDefault();
  if (!pendingCommand || sending) return;
  const { action, scope, name, expected } = pendingCommand;
  if (confirmation.value !== expected) {
    confirmation.setCustomValidity('Digite exatamente o texto indicado.');
    confirmation.reportValidity();
    return;
  }
  sending = true;
  byId('ssh-submit').disabled = true;
  byId('ssh-back').disabled = true;
  message('ssh-command-status', 'Aguardando a AD5X…');
  try {
    await request('', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, scope, name, newName: newName.value, confirmation: confirmation.value }),
    });
    dialog.close();
    if (action === 'reboot') {
      message('ssh-control-status', 'Comando aceito. Aguarde a impressora voltar à rede.');
      byId('ssh-reboot').focus();
    } else {
      message('ssh-file-operation', action === 'rename' ? 'Arquivo renomeado.' : 'Arquivo excluído.');
      await readFiles();
      scopeSelect.focus();
    }
  } catch (error) {
    message('ssh-command-status', error.message);
  } finally {
    sending = false;
    byId('ssh-submit').disabled = false;
    byId('ssh-back').disabled = false;
  }
}

byId('refresh-tools').addEventListener('click', refresh);
byId('read-log').addEventListener('click', readLog);
byId('ssh-reboot').addEventListener('click', () => confirmCommand('reboot'));
byId('ssh-back').addEventListener('click', () => dialog.close());
byId('ssh-form').addEventListener('submit', submit);
scopeSelect.addEventListener('change', () => {
  message('ssh-file-operation');
  readFiles();
});
confirmation.addEventListener('input', () => confirmation.setCustomValidity(''));
dialog.addEventListener('cancel', event => {
  if (sending) event.preventDefault();
});
refresh();
