import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MiB = 1024 * 1024;
const downloadLimit = 512 * MiB;
const logLimit = 64 * 1024;
const resultLimit = 500;
const meshConfigPaths = ['/opt/config/printer.cfg', '/root/printer_data/config/printer.cfg', '/usr/data/config/printer.cfg'];
const printExtension = /\.(?:gcode|gx|g|3mf)$/i;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const shellPrelude = `
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
unset CDPATH
enter() {
  cd -P "$1" 2>/dev/null && [ "$PWD" = "$1" ]
}
regular() {
  [ ! -L "$1" ] && [ -f "$1" ]
}
open_file() {
  regular "$1" || exit 44
  exec 3< "$1"
  [ -f /proc/self/fd/3 ] && [ "$(readlink /proc/self/fd/3)" = "\${PWD%/}/\${1#./}" ] || exit 44
}
file_size() {
  size=$(stat -Lc '%s' /proc/self/fd/3) || exit 1
  case "$size" in ''|*[!0-9]*) exit 1 ;; esac
  [ "$size" -le "$1" ] || exit 45
}
`;

const listScript = `
enter "$1" || exit 44
count=0
for f in ./* ./.[!.]* ./..?*; do
  case "$f" in
    *.[gG][cC][oO][dD][eE]|*.[gG][xX]|*.[gG]|*.3[mM][fF]) ;;
    *) continue ;;
  esac
  regular "$f" || continue
  size=$(stat -c '%s' "$f") || continue
  printf '%s\\000%s\\000' "$size" "\${f#./}"
  count=$((count + 1))
  [ "$count" -lt "$2" ] || break
done
`;

const downloadScript = `
enter "$1" || exit 44
open_file "./$2"
file_size "$3"
printf '%s\\n' "$size"
head -c "$size" <&3
`;

const readFileScript = `
enter "$1" || exit 44
open_file "./$2"
file_size "$3"
head -c "$size" <&3
`;

const logScript = `
enter "$1" || exit 44
open_file "./$2"
tail -c "$3" <&3
`;

const diagnosticsScript = `
storage() (
  enter "$2" || exit 0
  LC_ALL=C df -kP . | awk -v scope="$1" 'NR == 2 {print scope, $2, $3, $4}'
)
storage system /
storage printer "$1"
storage usb "$2"
`;

const renameScript = `
enter "$1" || exit 44
regular "./$2" || exit 44
[ ! -e "./$3" ] && [ ! -L "./$3" ] || exit 46
mv -nT "./$2" "./$3" || exit 1
[ ! -e "./$2" ] && [ ! -L "./$2" ] || exit 46
`;

const removeScript = `
enter "$1" || exit 44
regular "./$2" || exit 44
rm "./$2"
`;

class SshError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function statusError(code) {
  if (code === 44) return new SshError(404, 'Arquivo ou diretório configurado indisponível.');
  if (code === 45) return new SshError(413, 'Arquivo maior que o limite desta operação.');
  if (code === 46) return new SshError(409, 'Já existe um item com o nome de destino.');
  return new SshError(502, 'A operação SSH não foi confirmada. Confira a configuração e o estado da AD5X.');
}

function localPath(value) {
  if (typeof value !== 'string' || /[\p{C}"%$~]/u.test(value)) return '';
  const normalized = value.replaceAll('\\', '/');
  return /^\/(?!\/)|^[a-z]:\//i.test(normalized) ? normalized : '';
}

function remotePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.endsWith('/')) return '';
  if (/[\p{C}]/u.test(value) || posix.normalize(value) !== value) return '';
  return value;
}

function validName(value) {
  return typeof value === 'string' && Buffer.byteLength(value) <= 255
    && !/[\p{C}\\/*?\[\]]/u.test(value) && printExtension.test(value);
}

function quote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function downloadHeader(res, name, type, size) {
  const label = encodeURIComponent(name).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16)}`);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${label}`);
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Length', size);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function parseFiles(buffer) {
  const files = [];
  let start = 0;
  let count = 0;
  while (start < buffer.length && count < resultLimit) {
    const separator = buffer.indexOf(0, start);
    const end = separator === -1 ? -1 : buffer.indexOf(0, separator + 1);
    if (end === -1) throw statusError();
    const digits = buffer.toString('latin1', start, separator);
    const nameBytes = buffer.subarray(separator + 1, end);
    count++;
    start = end + 1;
    if (!/^\d+$/.test(digits)) continue;
    const size = Number(digits);
    let name;
    try {
      name = decoder.decode(nameBytes);
    } catch {
      continue;
    }
    if (validName(name) && Number.isSafeInteger(size) && size >= 0) files.push({ name, size });
  }
  files.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { numeric: true }));
  return { files, truncated: start < buffer.length };
}

function parseDiagnostics(text) {
  const storage = [];
  for (const row of text.trim().split('\n')) {
    const [scope, ...fields] = row.split(/ +/);
    if (!['system', 'printer', 'usb'].includes(scope) || fields.length !== 3 || fields.some(field => !/^\d+$/.test(field))) continue;
    const sizes = fields.map(field => Number(field) * 1024);
    if (!sizes.every(Number.isSafeInteger)) continue;
    const [totalBytes, usedBytes, availableBytes] = sizes;
    storage.push({ scope, totalBytes, usedBytes, availableBytes });
  }
  if (storage.length === 0) throw statusError();
  return { storage };
}

export function createSshTools({
  host, user, port = 22, identityFile, knownHostsFile, filesDir, usbDir,
  configPath, logPath, shaperXPath, shaperYPath, canMutate, canRead,
} = {}, { spawn: spawnProcess = spawn } = {}) {
  const target = typeof host === 'string' ? host.replace(/^\[(.+)\]$/, '$1') : '';
  const server = isIP(target) || /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?$/i.test(target);
  const account = typeof user === 'string' && /^[a-z0-9_][a-z0-9_.-]*$/i.test(user);
  const sshPort = typeof port === 'string' && /^\d+$/.test(port) ? Number(port) : port;
  const identity = localPath(identityFile);
  const knownHosts = localPath(knownHostsFile);
  const enabled = Boolean(server && account && Number.isInteger(sshPort) && sshPort > 0 && sshPort <= 65535 && identity && knownHosts);
  const roots = { printer: remotePath(filesDir), usb: remotePath(usbDir) };
  const config = remotePath(configPath);
  const log = remotePath(logPath);
  const shaper = { x: remotePath(shaperXPath), y: remotePath(shaperYPath) };
  let mutationPending = false;

  function status() {
    return {
      enabled,
      writeEnabled: enabled && typeof canMutate === 'function',
      scopes: { printer: enabled && Boolean(roots.printer), usb: enabled && Boolean(roots.usb) },
      logAvailable: enabled && Boolean(log),
      backupAvailable: enabled && Boolean(config),
      shaperAvailable: { x: enabled && Boolean(shaper.x), y: enabled && Boolean(shaper.y) },
    };
  }

  function start(script, values, timeout) {
    const remote = ['sh', '-c', quote(shellPrelude + script), 'ad5x-tools', ...values.map(quote)].join(' ');
    const child = spawnProcess('ssh', [
      '-F', 'none', '-T', '-p', String(sshPort), '-l', user, '-i', identity,
      '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'IdentitiesOnly=yes',
      '-o', 'IdentityAgent=none', '-o', 'GlobalKnownHostsFile=none', '-o', `UserKnownHostsFile="${knownHosts}"`,
      '-o', 'UpdateHostKeys=no', '-o', 'PreferredAuthentications=publickey',
      '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=1', '-o', 'ServerAliveInterval=5',
      '-o', 'ServerAliveCountMax=2', '--', target, remote,
    ], { stdio: ['ignore', 'pipe', 'ignore'], shell: false, windowsHide: true });
    const completed = new Promise(resolve => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
    });
    const timer = setTimeout(() => child.kill(), timeout);
    timer.unref();
    completed.then(() => clearTimeout(timer));
    return { child, completed, stop: () => { clearTimeout(timer); child.kill(); } };
  }

  async function collect(script, values, limit = MiB) {
    const { child, completed, stop } = start(script, values, 15000);
    try {
      const chunks = [];
      let total = 0;
      for await (const chunk of child.stdout) {
        total += chunk.length;
        if (total > limit) throw statusError(45);
        chunks.push(chunk);
      }
      const code = await completed;
      if (code !== 0) throw statusError(code);
      return Buffer.concat(chunks);
    } finally {
      stop();
    }
  }

  function root(scope) {
    if (scope !== 'printer' && scope !== 'usb') throw new SshError(400, 'Selecione o armazenamento da AD5X ou do USB.');
    if (!roots[scope]) throw new SshError(503, 'Este armazenamento ainda não foi configurado.');
    return roots[scope];
  }

  async function checkRead() {
    if (!enabled) throw new SshError(503, 'Configure o acesso SSH por chave da AD5X.');
    if (canRead && !await canRead()) throw new SshError(403, 'A leitura SSH não está disponível.');
  }

  async function readConfigured(path, script = readFileScript, limit = MiB) {
    if (!path) throw new SshError(503, 'O caminho deste arquivo ainda não foi configurado.');
    return collect(script, [posix.dirname(path), posix.basename(path), limit], limit);
  }

  async function readMeshConfig(parse = text => text) {
    await checkRead();
    if (configPath) return parse((await readConfigured(config)).toString('utf8'));

    let parseError;
    for (const path of meshConfigPaths) {
      let contents;
      try {
        contents = await readConfigured(path);
      } catch (error) {
        if (error.status === 404) continue;
        throw error;
      }

      try {
        return parse(contents.toString('utf8'));
      } catch (error) {
        parseError = error;
      }
    }
    throw parseError ?? new SshError(404, 'Nenhum printer.cfg foi encontrado nos caminhos conhecidos da AD5X.');
  }

  async function readShaper(axis) {
    if (axis !== 'x' && axis !== 'y') throw new SshError(400, 'Selecione o eixo X ou Y.');
    await checkRead();
    return (await readConfigured(shaper[axis], readFileScript, 8 * MiB)).toString('utf8');
  }

  async function download(path, name, res) {
    const { child, completed, stop } = start(downloadScript, [path, name, downloadLimit], 120000);
    res?.once('close', stop);
    try {
      const chunks = child.stdout[Symbol.asyncIterator]();
      let prefix = '';
      let body;
      while (!body) {
        const { value, done } = await chunks.next();
        if (done) throw statusError(await completed);
        const line = value.indexOf(10);
        prefix += value.subarray(0, line === -1 ? value.length : line).toString('latin1');
        if (!/^\d{0,10}$/.test(prefix)) throw statusError();
        if (line !== -1) body = value.subarray(line + 1);
      }
      const size = Number(prefix);
      if (!prefix || size > downloadLimit) throw statusError(45);
      async function* blocks() {
        yield body;
        yield* { [Symbol.asyncIterator]: () => chunks };
      }
      async function* file() {
        let remaining = size;
        for await (const block of blocks()) {
          remaining -= block.length;
          if (remaining < 0) throw statusError();
          yield block;
        }
        if (remaining || await completed !== 0) throw statusError();
      }
      downloadHeader(res, name, 'application/octet-stream', size);
      await pipeline(Readable.from(file()), res);
    } finally {
      res?.off('close', stop);
      stop();
    }
  }

  async function handleGet(url, res, send) {
    if (url.pathname === '/api/tools/ssh/status') return send(200, status());
    try {
      await checkRead();
      if (url.pathname === '/api/tools/ssh/files') {
        const buffer = await collect(listScript, [root(url.searchParams.get('scope')), resultLimit + 1]);
        return send(200, parseFiles(buffer));
      }
      if (url.pathname === '/api/tools/ssh/download') {
        const path = root(url.searchParams.get('scope'));
        const name = url.searchParams.get('name');
        if (!validName(name)) throw new SshError(400, 'Nome de arquivo de impressão inválido.');
        return await download(path, name, res);
      }
      if (url.pathname === '/api/tools/ssh/diagnostics') {
        const buffer = await collect(diagnosticsScript, [roots.printer, roots.usb], 8192);
        return send(200, parseDiagnostics(buffer.toString('utf8')));
      }
      if (url.pathname === '/api/tools/ssh/log') {
        const buffer = await readConfigured(log, logScript, logLimit);
        return send(200, { text: buffer.toString('utf8') });
      }
      if (url.pathname === '/api/tools/ssh/backup') {
        const buffer = await readConfigured(config);
        downloadHeader(res, 'ad5x-printer.cfg', 'text/plain; charset=utf-8', buffer.length);
        return res.end(buffer);
      }
      return send(404, { error: 'Ferramenta SSH desconhecida.' });
    } catch (error) {
      if (res?.destroyed) return;
      if (res?.headersSent) return res.destroy();
      const failure = error instanceof SshError ? error : statusError();
      return send(failure.status, { error: failure.message });
    }
  }

  async function command({ action, scope, name, newName, confirmation } = {}, send) {
    if (!enabled || typeof canMutate !== 'function') return send(503, { error: 'Os comandos SSH não estão configurados.' });
    if (!['rename', 'remove', 'reboot'].includes(action)) return send(400, { error: 'Comando SSH desconhecido.' });
    if (confirmation !== (action === 'reboot' ? 'REINICIAR' : name) || typeof confirmation !== 'string') {
      return send(400, { error: 'Digite o texto de confirmação da operação.' });
    }
    let path;
    try {
      if (action !== 'reboot') {
        path = root(scope);
        if (!validName(name) || (action === 'rename' && (!validName(newName) || newName === name))) {
          return send(400, { error: 'Informe nomes válidos e diferentes para os arquivos.' });
        }
      }
    } catch (error) {
      return send(error.status, { error: error.message });
    }
    if (mutationPending) return send(409, { error: 'Aguarde a operação SSH em andamento.' });
    mutationPending = true;
    try {
      if (!await canMutate()) return send(409, { error: 'A AD5X precisa estar pronta e sem erro para executar este comando.' });
      if (action === 'reboot') await collect('reboot', [], 8192);
      if (action === 'remove') await collect(removeScript, [path, name], 8192);
      if (action === 'rename') await collect(renameScript, [path, name, newName], 8192);
      return send(200, { ok: true });
    } catch (error) {
      const failure = error instanceof SshError ? error : statusError();
      return send(failure.status, { error: failure.message });
    } finally {
      mutationPending = false;
    }
  }

  return { enabled, status, command, handleGet, readMeshConfig, readShaper, busy: () => mutationPending };
}
