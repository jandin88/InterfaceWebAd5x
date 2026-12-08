import { randomUUID } from 'node:crypto';

const maximumInput = 2_000_000;
const maximumSide = 51;
const maximumProfiles = 40;
const maximumSamples = 5000;
const profilePattern = /^[A-Za-z0-9_-]{1,40}$/;
const safePrintStates = new Set(['standby', 'complete', 'cancelled']);
const safeIdleStates = new Set(['Idle', 'Ready']);
const macroCommands = new Map([
  ['level', 'AUTO_FULL_BED_LEVEL'], ['pidBed', 'PID_TUNE_BED'], ['pidNozzle', 'PID_TUNE_EXTRUDER'],
  ['vibration', 'ZSHAPER'], ['loadProfile', 'BED_MESH_PROFILE'], ['saveProfile', 'BED_MESH_PROFILE'],
]);
const axisNames = ['x', 'y'];

class ToolError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function textInput(content) {
  if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > maximumInput) {
    throw new ToolError(400, 'Envie um arquivo de texto válido com até 2 MB.');
  }
  return content.trim();
}

function displayName(name, fallback = 'Malha sem nome') {
  return typeof name === 'string' && name.trim() ? name.trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 80) || fallback : fallback;
}

function numberCell(value) {
  const text = value?.trim();
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
}

function normalizeMesh(input) {
  const { points, min, max, xCount, yCount, measuredAt } = input ?? {};
  const length = size => Number.isInteger(size) && size >= 2 && size <= maximumSide;
  const pair = value => Array.isArray(value) && value.length === 2
    && value.every(coordinate => Number.isFinite(coordinate) && Math.abs(coordinate) <= 10_000);
  if (!Array.isArray(points) || !length(points.length) || !Array.isArray(points[0]) || !length(points[0].length)
    || (xCount !== undefined && xCount !== points[0].length) || (yCount !== undefined && yCount !== points.length)
    || points.some(row => !Array.isArray(row) || row.length !== points[0].length
      || row.some(value => !Number.isFinite(value) || Math.abs(value) > 1000))) {
    throw new ToolError(400, 'A malha precisa ter dimensões coerentes e valores Z válidos em milímetros.');
  }
  if (!pair(min) || !pair(max) || min.some((value, index) => value >= max[index])) {
    throw new ToolError(400, 'Informe os limites mínimo e máximo de X e Y em milímetros.');
  }
  let date = null;
  if (measuredAt !== undefined && measuredAt !== null) {
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i;
    const timestamp = typeof measuredAt === 'string' && iso.test(measuredAt) ? Date.parse(measuredAt) : NaN;
    if (!Number.isFinite(timestamp)) throw new ToolError(400, 'Informe measuredAt como uma data ISO 8601 com fuso horário.');
    date = new Date(timestamp).toISOString();
  }
  return { name: displayName(input.name), min, max, points, measuredAt: date };
}

function configProfiles(content) {
  const profiles = new Map();
  let current;
  let readingPoints = false;
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/^\s*#\*#\s?/, '').split(/[;#]/, 1)[0].trim();
    if (!line) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      const name = /^bed_mesh\s+(.+)$/i.exec(section[1])?.[1].trim();
      current = name ? { name, points: [] } : null;
      if (current) profiles.set(name, current);
      readingPoints = false;
    } else if (current) {
      const field = /^(\w+)\s*[:=]\s*(.*)$/.exec(line);
      if (field) {
        readingPoints = field[1].toLowerCase() === 'points';
        if (readingPoints) {
          current.points = [];
          if (field[2]) current.points.push(field[2].split(',').map(numberCell));
        } else if (['min_x', 'min_y', 'max_x', 'max_y', 'x_count', 'y_count'].includes(field[1].toLowerCase())) {
          current[field[1].toLowerCase()] = numberCell(field[2]);
        }
      } else if (readingPoints) current.points.push(line.split(',').map(numberCell));
    }
  }
  if (!profiles.size) throw new ToolError(400, 'Nenhum perfil [bed_mesh nome] com pontos encontrado no printer.cfg.');
  return [...profiles.values()].map(profile => normalizeMesh({ ...profile,
    min: [profile.min_x, profile.min_y], max: [profile.max_x, profile.max_y],
    xCount: profile.x_count, yCount: profile.y_count,
  }));
}

export function parseMeshFile(content) {
  const body = textInput(content);
  if (/^[\[{]/.test(body) && !/^\[\s*[a-z_]/i.test(body)) {
    let json;
    try { json = JSON.parse(body); }
    catch { throw new ToolError(400, 'O arquivo JSON da malha é inválido.'); }
    const profiles = Array.isArray(json) ? json : [json];
    if (!profiles.length || profiles.length > maximumProfiles) throw new ToolError(400, 'Informe de 1 a 40 malhas por arquivo.');
    return profiles.map(normalizeMesh);
  }
  const profiles = configProfiles(body);
  if (profiles.length > maximumProfiles) throw new ToolError(400, 'Informe até 40 perfis por arquivo.');
  return profiles;
}

export function parseShaperCsv(content) {
  const lines = textInput(content).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const headerIndex = lines.findIndex(line => /^#?\s*(?:freq|frequency)\s*,/i.test(line));
  if (headerIndex < 0) throw new ToolError(400, 'Envie o CSV de espectro do Klipper com frequência e colunas PSD.');
  const headers = lines[headerIndex].split(',').map(item => item.toLowerCase().trim());
  const columns = ['psd_x', 'psd_y', 'psd_z', 'psd_xyz'].filter(column => headers.includes(column));
  const data = lines.slice(headerIndex + 1).filter(line => !line.startsWith('#'));
  if (!columns.length || data.length < 2 || data.length > maximumSamples) {
    throw new ToolError(400, 'Use um CSV do Klipper com colunas PSD e entre 2 e 5.000 frequências.');
  }
  const positions = [0, ...columns.map(column => headers.indexOf(column))];
  const rows = data.map(line => {
    const cells = line.split(',');
    return positions.map(index => numberCell(cells[index]));
  });
  if (rows.some((row, index) => row.some(value => !Number.isFinite(value) || value < 0 || value > 1e30)
    || row[0] > 100_000 || (index > 0 && row[0] <= rows[index - 1][0]))) {
    throw new ToolError(400, 'O CSV precisa ter frequências em ordem crescente e valores PSD válidos.');
  }
  return { columns, rows };
}

function moonrakerOrigin(address) {
  let url;
  try { url = new URL(address); }
  catch { return null; }
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    && url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
}

function availableMesh(input) {
  try { return normalizeMesh(input); }
  catch { return null; }
}

function meshState(status) {
  const bed = status.bed_mesh ?? {};
  const active = availableMesh({ name: bed.profile_name, min: bed.mesh_min, max: bed.mesh_max, points: bed.probed_matrix });
  const profiles = Object.entries(bed.profiles ?? {}).slice(0, maximumProfiles).map(([profileName, profile]) => {
    const params = profile?.mesh_params ?? {};
    return availableMesh({ name: profileName, min: [params.min_x, params.min_y], max: [params.max_x, params.max_y],
      points: profile?.points, xCount: params.x_count, yCount: params.y_count });
  }).filter(Boolean);
  return { active, profiles };
}

function idlePrinter(status) {
  return status.webhooks?.state === 'ready' && safePrintStates.has(status.print_stats?.state)
    && safeIdleStates.has(status.idle_timeout?.state) && status.virtual_sdcard?.is_active === false
    && status.pause_resume?.is_paused === false;
}

function integer(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ToolError(400, `${label} deve ser um número inteiro de ${min} a ${max}.`);
  }
  return value;
}

function macroScript(selection) {
  const { macro, axis, profile } = selection;
  const command = macroCommands.get(macro);
  if (!command) throw new ToolError(400, 'Selecione uma operação Z-Mod disponível.');
  switch (macro) {
    case 'level': {
      const nozzle = integer(selection.nozzle, 150, 265, 'Temperatura do bico');
      const bed = integer(selection.bed, 30, 100, 'Temperatura da mesa');
      return `${command} EXTRUDER_TEMP=${nozzle} BED_TEMP=${bed} PROFILE=painel SAVE=0`;
    }
    case 'pidBed':
      return `${command} TEMPERATURE=${integer(selection.bed, 30, 100, 'Temperatura da mesa')}`;
    case 'pidNozzle':
      return `${command} TEMPERATURE=${integer(selection.nozzle, 150, 265, 'Temperatura do bico')} COOLER=${integer(selection.fan, 0, 100, 'Velocidade da ventoinha')}`;
    case 'vibration':
      if (!['x', 'y', 'both'].includes(axis)) throw new ToolError(400, 'Selecione os eixos para a calibração.');
      return `${command} X=${axis === 'y' ? 0 : 1} Y=${axis === 'x' ? 0 : 1}`;
    case 'loadProfile':
    case 'saveProfile':
      if (typeof profile !== 'string' || !profilePattern.test(profile)) {
        throw new ToolError(400, 'Use até 40 letras sem acento, números, hífens ou sublinhados no nome do perfil.');
      }
      return `${command} ${macro === 'loadProfile' ? 'LOAD' : 'SAVE'}=${profile}`;
  }
}

async function allowed(check) {
  try { return (await check?.()) === true; }
  catch { return false; }
}

export function createMeshTools({ store, ssh, moonrakerUrl, moonrakerKey, canMutate, canRead }) {
  const origin = moonrakerOrigin(moonrakerUrl);
  const sshMesh = Boolean(ssh?.enabled && typeof ssh.readMeshConfig === 'function');
  const shaperAxes = ssh?.enabled && typeof ssh.readShaper === 'function'
    ? axisNames.filter(axis => !Array.isArray(ssh.shaperAxes) || ssh.shaperAxes.includes(axis)) : [];
  let running = false;

  async function moonraker(path, body, timeout = 3500) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (moonrakerKey) headers['X-Api-Key'] = moonrakerKey;
    const response = await fetch(`${origin}${path}`, { method: body ? 'POST' : 'GET', headers,
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout), redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Resposta Moonraker inválida.');
    }
    const data = await response.json();
    if (data.error || !Object.hasOwn(data, 'result')) throw new Error('Resposta Moonraker inválida.');
    return data.result;
  }

  async function query(details = true) {
    const objects = { print_stats: ['state'], webhooks: ['state'], idle_timeout: ['state'],
      virtual_sdcard: ['is_active'], pause_resume: ['is_paused'] };
    if (details) objects.bed_mesh = ['profile_name', 'mesh_min', 'mesh_max', 'probed_matrix', 'profiles'];
    const result = await moonraker('/printer/objects/query', { objects });
    if (!result?.status || typeof result.status !== 'object') throw new Error('Estado Moonraker inválido.');
    return result.status;
  }

  async function supported() {
    const [help, list] = await Promise.all([moonraker('/printer/gcode/help').catch(() => null),
      moonraker('/printer/objects/list').catch(() => null)]);
    const objects = new Set(Array.isArray(list?.objects) ? list.objects.map(name => String(name).toUpperCase()) : []);
    return [...macroCommands].filter(([, command]) => (help && Object.hasOwn(help, command))
      || objects.has(`GCODE_MACRO ${command}`)).map(([key]) => key);
  }

  async function status() {
    const { meshTools } = await store.read();
    const result = { snapshots: meshTools?.snapshots ?? [], shaper: meshTools?.shaper ?? {},
      ssh: { mesh: sshMesh, shaperAxes }, moonraker: { enabled: Boolean(origin), available: false,
        busy: running, canRun: false, macros: [], active: null, profiles: [] } };
    if (!origin || !await allowed(canRead)) return result;
    try {
      const [printer, macros] = await Promise.all([query(), supported()]);
      Object.assign(result.moonraker, { available: true, ...meshState(printer),
        busy: running, canRun: !running && idlePrinter(printer), macros,
        loadableProfiles: Object.keys(printer.bed_mesh?.profiles ?? {}).filter(name => profilePattern.test(name)).slice(0, maximumProfiles),
      });
    } catch {
      // Snapshots and local imports remain available while the printer is offline.
    }
    return result;
  }

  async function saveMeshes(meshes, source) {
    const savedAt = new Date().toISOString();
    return store.update(data => {
      const saved = data.meshTools ??= {};
      const snapshots = meshes.map(mesh => ({ ...mesh, id: randomUUID(), source, savedAt }));
      saved.snapshots = [...snapshots, ...(saved.snapshots ?? [])].slice(0, maximumProfiles);
      return { ok: true, ids: snapshots.map(mesh => mesh.id) };
    });
  }

  async function saveShaper(axis, content, source, name) {
    const measurement = { ...parseShaperCsv(content), source, name: displayName(name, `Eixo ${axis.toUpperCase()}`),
      savedAt: new Date().toISOString() };
    return store.update(data => {
      const saved = data.meshTools ??= {};
      (saved.shaper ??= {})[axis] = measurement;
      return { ok: true };
    });
  }

  async function remoteRead(available, read, error) {
    if (!available) throw new ToolError(409, 'A fonte solicitada precisa ser configurada no servidor.');
    if (!await allowed(canRead)) throw new ToolError(409, 'Aguarde a operação em andamento na AD5X.');
    try { return await read(); }
    catch (failure) {
      if (failure instanceof ToolError) throw failure;
      throw new ToolError(502, error);
    }
  }

  async function runMacro(selection) {
    const script = macroScript(selection);
    if (!origin) throw new ToolError(409, 'Configure o Moonraker no servidor para usar macros.');
    if (running) throw new ToolError(409, 'Aguarde a operação em andamento na AD5X.');
    running = true;
    try {
      if (!await allowed(canMutate)) throw new ToolError(409, 'A AD5X precisa estar pronta e sem impressão em andamento.');
      let printer;
      let macros;
      try {
        const profileOperation = ['loadProfile', 'saveProfile'].includes(selection.macro);
        [printer, macros] = await Promise.all([query(profileOperation), supported()]);
      } catch {
        throw new ToolError(502, 'Não foi possível consultar o estado do Moonraker.');
      }
      if (!idlePrinter(printer)) throw new ToolError(409, 'Klipper precisa estar pronto, sem impressão ou pausa em andamento.');
      if (!macros.includes(selection.macro)) throw new ToolError(409, 'O firmware ativo não anunciou essa macro.');
      const profiles = printer.bed_mesh?.profiles ?? {};
      if (selection.macro === 'loadProfile' && !Object.hasOwn(profiles, selection.profile)) {
        throw new ToolError(409, 'O perfil informado não está disponível no Klipper.');
      }
      if (selection.macro === 'saveProfile' && (!meshState(printer).active
        || Object.keys(profiles).some(name => name.toLowerCase() === selection.profile.toLowerCase()))) {
        throw new ToolError(409, 'Ative uma malha e escolha um nome novo para o perfil.');
      }
      try {
        if (await moonraker('/printer/gcode/script', { script }, 15 * 60_000) !== 'ok') throw new Error('Comando não confirmado.');
        return { ok: true };
      } catch {
        throw new ToolError(502, 'Moonraker não confirmou o resultado. Confira a impressora antes de tentar novamente.');
      }
    } finally {
      running = false;
    }
  }

  async function command(selection, send) {
    try {
      const { action, axis } = selection ?? {};
      if (['importShaper', 'syncShaper'].includes(action) && !axisNames.includes(axis)) {
        throw new ToolError(400, 'Escolha o eixo X ou Y.');
      }
      let result;
      switch (action) {
        case 'importMesh':
          result = await saveMeshes(parseMeshFile(selection.content), 'file');
          break;
        case 'syncMesh': {
          const meshes = await remoteRead(sshMesh, () => ssh.readMeshConfig(parseMeshFile),
            'Não foi possível ler o printer.cfg. Confira o acesso SSH e o local da configuração na AD5X.');
          result = await saveMeshes(meshes, 'ssh');
          break;
        }
        case 'importShaper':
          result = await saveShaper(axis, selection.content, 'file', selection.name);
          break;
        case 'syncShaper': {
          const content = await remoteRead(shaperAxes.includes(axis), () => ssh.readShaper(axis), 'Não foi possível ler o CSV via SSH.');
          result = await saveShaper(axis, content, 'ssh');
          break;
        }
        case 'saveMoonrakerMesh': {
          const printer = await remoteRead(Boolean(origin), () => query(), 'Não foi possível ler a malha do Moonraker.');
          const meshes = meshState(printer);
          const mesh = selection.profile ? meshes.profiles.find(profile => profile.name === selection.profile) : meshes.active;
          if (!mesh) throw new ToolError(409, 'A malha selecionada não está disponível no Klipper.');
          result = await saveMeshes([mesh], 'moonraker');
          break;
        }
        case 'runMacro':
          result = await runMacro(selection);
          break;
        default:
          throw new ToolError(400, 'Selecione uma operação válida para a malha ou a vibração.');
      }
      return send(200, result);
    } catch (error) {
      if (error instanceof ToolError) return send(error.status, { error: error.message });
      return send(500, { error: 'Falha ao acessar os dados da malha e da vibração.' });
    }
  }

  return { status, command, remoteConfigured: sshMesh || Boolean(origin), busy: () => running };
}
