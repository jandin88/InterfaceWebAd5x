import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const jobStates = new Set(['heating', 'printing', 'pausing', 'pause', 'paused']);
const idleStates = new Set(['ready', 'idle']);

export function panelStore(file) {
  let data;
  let pending = Promise.resolve();

  async function load() {
    if (data) return data;
    if (file) {
      try {
        const saved = JSON.parse(await readFile(file, 'utf8'));
        if (saved?.version !== 1 || !Array.isArray(saved.queue) || !Array.isArray(saved.history)
          || !saved.stock || typeof saved.stock !== 'object') throw new Error('Dados do painel inválidos.');
        return data = saved;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return data = { version: 1, queue: [], stock: {}, history: [], active: null, completedFile: '' };
  }

  function update(change) {
    const operation = pending.then(async () => {
      const current = await load();
      const next = structuredClone(current);
      const result = change(next);
      const serialized = JSON.stringify(next);
      if (serialized === JSON.stringify(current)) return result;
      if (file) {
        const temporary = `${file}.${randomUUID()}.tmp`;
        await mkdir(dirname(file), { recursive: true });
        try {
          await writeFile(temporary, serialized, { mode: 0o600 });
          await rename(temporary, file);
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => {});
          throw error;
        }
      }
      data = next;
      return result;
    });
    pending = operation.catch(() => {});
    return operation;
  }

  return { update, read: () => pending.then(load) };
}

function newJob(file, at, elapsed) {
  const startedAt = Number.isFinite(elapsed) && elapsed > 0 ? at - elapsed * 1000 : at;
  return { id: randomUUID(), file, startedAt, updatedAt: at, events: [] };
}

function addEvent(job, state, at, error) {
  const last = job.events.at(-1);
  if (last?.state === state && last.error === error) return false;
  job.events.push({ state, at, ...(error ? { error } : {}) });
  if (job.events.length > 60) job.events.splice(1, 1);
  return true;
}

function finishJob(data, outcome, at) {
  const job = data.active;
  addEvent(job, outcome, at);
  Object.assign(job, { state: outcome, endedAt: at, updatedAt: at });
  data.history.unshift(job);
  data.history.length = Math.min(data.history.length, 100);
  data.active = null;
}

export function observeJob(data, { file, state, progress, elapsed, error }, at = Date.now()) {
  if (state === 'completed') {
    const completedFile = file || data.active?.file;
    if (!completedFile || (!data.active && completedFile === data.completedFile)) return;
    if (data.active?.file !== completedFile) {
      if (data.active) finishJob(data, 'unconfirmed', at);
      data.active = newJob(completedFile, at, elapsed);
    }
    data.active.progress = 100;
    data.active.elapsed = elapsed ?? data.active.elapsed;
    data.completedFile = completedFile;
    finishJob(data, 'completed', at);
    return;
  }
  data.completedFile = '';

  if (file && jobStates.has(state) && data.active?.file !== file) {
    if (data.active) finishJob(data, 'unconfirmed', at);
    data.active = newJob(file, at, elapsed);
  }
  const job = data.active;
  if (!job) return;
  if (idleStates.has(state)) {
    const cancelled = job.state === 'cancel' || (job.state === 'canceling' && at - job.cancelRequestedAt < 60_000);
    finishJob(data, cancelled ? 'cancelled' : job.state === 'error' ? 'error' : 'unconfirmed', at);
    return;
  }
  if (file && file !== job.file) return;
  // Save status transitions and percentage changes, without writing on every poll.
  const nextProgress = progress ?? job.progress ?? null;
  if (addEvent(job, state, at, error || undefined) || job.progress !== nextProgress) {
    Object.assign(job, { state, progress: nextProgress, elapsed: elapsed ?? job.elapsed, updatedAt: at });
  }
}
