import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { createSshTools } from './ssh-tools.mjs';

const config = {
  host: 'printer.example', user: 'operator', port: 2222,
  identityFile: '/keys/printer', knownHostsFile: '/keys/known hosts',
  filesDir: '/prints', usbDir: '/media/usb', configPath: '/cfg/printer.cfg',
};

function fakeSsh(stdout = '', code = 0) {
  const calls = [];
  function spawn(program, args, options) {
    calls.push({ program, args, options });
    const child = new EventEmitter();
    child.stdout = Readable.from([Buffer.from(stdout)]);
    child.stdout.once('end', () => child.emit('close', code));
    child.kill = () => child.stdout.destroy();
    return child;
  }
  return { calls, spawn };
}

async function get(tools, route, res) {
  let reply;
  await tools.handleGet(new URL(`http://localhost/api/tools/ssh/${route}`), res, (...args) => { reply = args; });
  return reply;
}

async function command(tools, selection) {
  let reply;
  await tools.command(selection, (...args) => { reply = args; });
  return reply;
}

test('SSH stays disabled without explicit identity and known-hosts files', async () => {
  const ssh = fakeSsh();
  const tools = createSshTools({ ...config, knownHostsFile: '' }, ssh);
  assert.equal(tools.enabled, false);
  assert.equal((await get(tools, 'files?scope=printer'))[0], 503);
  assert.equal(ssh.calls.length, 0);
});

test('listing uses the verified SSH identity and presents only print files', async () => {
  const ssh = fakeSsh('19\0Módulo !.3MF\0' + '5\0notes.txt\0');
  const tools = createSshTools(config, ssh);
  const [code, data] = await get(tools, 'files?scope=printer');
  assert.equal(code, 200);
  assert.deepEqual(data.files, [{ name: 'Módulo !.3MF', size: 19 }]);
  assert.deepEqual(ssh.calls.map(({ program }) => program), ['ssh']);
  const [{ args, options }] = ssh.calls;
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('IdentityAgent=none'));
  assert.ok(args.includes('UserKnownHostsFile="/keys/known hosts"'));
  assert.equal(options.shell, false);
  assert.equal(JSON.stringify(tools.status()).includes('/keys'), false);
});

test('unapproved scopes and non-basenames cannot trigger an SSH connection', async () => {
  const ssh = fakeSsh();
  const tools = createSshTools(config, ssh);
  assert.equal((await get(tools, 'files?scope=../cfg'))[0], 400);
  for (const name of ['../bad.3mf', 'dir\\bad.3mf', '*.3mf', 'bad\n.3mf', 'known_hosts']) {
    assert.equal((await get(tools, `download?scope=printer&name=${encodeURIComponent(name)}`))[0], 400);
  }
  assert.equal(ssh.calls.length, 0);
});

test('denied reads cannot open configured files', async () => {
  const ssh = fakeSsh();
  const tools = createSshTools({ ...config, canRead: async () => false }, ssh);
  assert.equal((await get(tools, 'backup'))[0], 403);
  await assert.rejects(tools.readMeshConfig());
  assert.equal(ssh.calls.length, 0);
});

test('checks only the operator-selected configuration path when it is set', async () => {
  const ssh = fakeSsh('', 44);
  const tools = createSshTools(config, ssh);
  await assert.rejects(tools.readMeshConfig(), { status: 404 });
  assert.equal(ssh.calls.length, 1);
  assert.match(ssh.calls[0].args.at(-1), /'\/cfg' 'printer\.cfg' '1048576'$/);
});

test('removing a file requires its exact name and a safe printer state', async () => {
  const ssh = fakeSsh();
  const tools = createSshTools({ ...config, canMutate: async () => false }, ssh);
  const selection = { action: 'remove', scope: 'printer', name: 'part.3mf' };
  assert.equal((await command(tools, { ...selection, confirmation: true }))[0], 400);
  assert.equal((await command(tools, { ...selection, confirmation: 'part.3mf' }))[0], 409);
  assert.equal(ssh.calls.length, 0);
});

test('SSH writes reserve the operation before checking printer state', async () => {
  const ssh = fakeSsh();
  let allow;
  const permission = new Promise(resolve => { allow = resolve; });
  const tools = createSshTools({ ...config, canMutate: () => permission }, ssh);
  const reboot = { action: 'reboot', confirmation: 'REINICIAR' };
  const first = command(tools, reboot);
  assert.equal(tools.busy(), true);
  assert.equal((await command(tools, reboot))[0], 409);
  allow(true);
  assert.deepEqual(await first, [200, { ok: true }]);
  assert.equal(ssh.calls.length, 1);
  assert.equal(tools.busy(), false);
});

test('download sends only the framed file content as an attachment', async () => {
  const ssh = fakeSsh('6\nABC123');
  const headers = {};
  const tools = createSshTools(config, ssh);
  const body = [];
  const res = new Writable({ write(chunk, encoding, done) { body.push(chunk); done(); } });
  res.setHeader = (name, value) => { headers[name] = value; };
  assert.equal(await get(tools, 'download?scope=printer&name=Peca.3mf', res), undefined);
  assert.equal(headers['Content-Length'], 6);
  assert.match(headers['Content-Disposition'], /attachment.*Peca\.3mf/);
  assert.equal(Buffer.concat(body).toString(), 'ABC123');
});

test('missing or linked file reported by SSH fails before download starts', async () => {
  const ssh = fakeSsh('', 44);
  const tools = createSshTools(config, ssh);
  assert.equal((await get(tools, 'download?scope=printer&name=Peca.3mf'))[0], 404);
});

const fixtureShell = process.env.AD5X_TEST_SHELL || (process.platform === 'linux' ? '/bin/sh' : '');

test('remote shell renames only the literal selected file and preserves an existing destination', { skip: !fixtureShell }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ad5x-ssh-'));
  const windows = process.platform === 'win32';
  const remote = windows
    ? directory.replaceAll('\\', '/').replace(/^([A-Z]):/i, (_, drive) => `/${drive.toLowerCase()}`)
    : directory;
  const name = "O'Connor; base.gcode";
  const existing = 'existing.gcode';
  const renamed = 'New name.gcode';
  const configFile = 'printer.cfg';
  try {
    await writeFile(join(directory, name), 'selected file');
    await writeFile(join(directory, existing), 'existing file');
    const tools = createSshTools({ ...config, filesDir: remote, configPath: `${remote}/${configFile}`, canMutate: async () => true }, {
      spawn: (_program, args, options) => spawn(fixtureShell, ['-c', args.at(-1)], { ...options, cwd: directory }),
    });
    const selection = { action: 'rename', scope: 'printer', name, confirmation: name };
    assert.equal((await command(tools, { ...selection, newName: existing }))[0], 409);
    assert.equal(await readFile(join(directory, existing), 'utf8'), 'existing file');
    assert.equal((await command(tools, { ...selection, newName: renamed }))[0], 200);
    assert.equal(await readFile(join(directory, renamed), 'utf8'), 'selected file');
    assert.deepEqual((await readdir(directory)).sort(), [renamed, existing].sort());
    await writeFile(join(directory, configFile), '[printer]\nmax_velocity: 200\n');
    assert.equal(await tools.readMeshConfig(), '[printer]\nmax_velocity: 200\n');
  } finally {
    await Promise.all([name, existing, renamed, configFile].map(file => rm(join(directory, file), { force: true })));
    await rmdir(directory);
  }
});
