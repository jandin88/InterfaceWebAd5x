import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const jobStates = new Set(['heating', 'printing', 'pausing', 'pause', 'paused']);
const idleStates = new Set(['ready', 'idle']);
const startObservationWindow = 5 * 60_000;
const basename = name => name.split(/[\\/]/).at(-1);

function sameJobFile(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  const name = basename(left);
  return name === basename(right) && (name === left || name === right);
}

const stockRevision = spool => spool?.revision ?? spool?.updatedAt ?? null;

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

export function planFilament(stock, file, mappings, slots) {
  return file.tools.map((tool, index) => {
    const { slotId } = mappings[index];
    const slot = slots.find(slot => slot.id + 1 === slotId);
    const spool = stock[slotId];
    const registered = spool && spool.material === slot.material && spool.color === slot.color;
    return { slotId, material: slot.material, color: slot.color,
      grams: tool.weight ?? (file.tools.length === 1 ? file.weight : null),
      revision: registered ? stockRevision(spool) : null };
  });
}

export function registerFilamentPlan(data, file, plan, requestedAt) {
  delete data.pendingFilament;
  const startedSinceRequest = job => sameJobFile(job?.file, file) && job.events[0]?.at >= requestedAt;
  if (startedSinceRequest(data.active)) data.active.filamentPlan = plan;
  else if (!data.history.some(startedSinceRequest)) data.pendingFilament = { file, plan, requestedAt };
}

function observeSpoolChanges(plan, slots) {
  for (const item of plan ?? []) {
    const slot = slots.find(slot => slot.id + 1 === item.slotId);
    if (slot && (slot.loaded === false || (slot.material && slot.material !== item.material)
      || (slot.color && slot.color !== item.color))) item.changed = true;
  }
}

function finishJob(data, outcome, at) {
  const job = data.active;
  addEvent(job, outcome, at);
  Object.assign(job, { state: outcome, endedAt: at, updatedAt: at });
  if (job.filamentPlan) {
    job.filamentUsage = job.filamentPlan.map(item => {
      const { slotId, grams } = item;
      const entry = { slotId, grams };
      if (outcome !== 'completed') return { ...entry, status: 'unfinished' };
      if (grams === null) return { ...entry, status: 'unknown-weight' };
      if (item.revision === null) return { ...entry, status: 'unregistered' };
      const spool = data.stock[slotId];
      if (item.changed || stockRevision(spool) !== item.revision
        || spool?.material !== item.material || spool.color !== item.color) return { ...entry, status: 'spool-changed' };

      const remaining = Math.max(0, Math.round((spool.grams - grams) * 1000) / 1000);
      Object.assign(spool, { grams: remaining, updatedAt: at });
      return { ...entry, status: 'applied', remaining };
    });
    delete job.filamentPlan;
  }
  data.history.unshift(job);
  data.history.length = Math.min(data.history.length, 100);
  data.active = null;
}

export function observeJob(data, { file, state, progress, elapsed, error, slots = [] }, at = Date.now()) {
  const pending = data.pendingFilament;
  if (pending && (at - pending.requestedAt > startObservationWindow || state === 'cancel' || state === 'error')) {
    delete data.pendingFilament;
  }
  if (state === 'completed') {
    const completedFile = file || data.active?.file;
    if (!completedFile || (!data.active && sameJobFile(completedFile, data.completedFile))) return;
    if (!sameJobFile(data.active?.file, completedFile)) {
      if (data.active) finishJob(data, 'unconfirmed', at);
      data.active = newJob(completedFile, at, elapsed);
    }
    observeSpoolChanges(data.active.filamentPlan, slots);
    data.active.progress = 100;
    data.active.elapsed = elapsed ?? data.active.elapsed;
    data.completedFile = completedFile;
    finishJob(data, 'completed', at);
    return;
  }
  data.completedFile = '';

  if (file && jobStates.has(state)) {
    if (!sameJobFile(data.active?.file, file)) {
      if (data.active) finishJob(data, 'unconfirmed', at);
      data.active = newJob(file, at, elapsed);
    }
    if (data.pendingFilament) {
      if (sameJobFile(data.pendingFilament.file, file)) data.active.filamentPlan = data.pendingFilament.plan;
      delete data.pendingFilament;
    }
  }
  const job = data.active;
  if (!job) return;
  if (idleStates.has(state)) {
    const cancelled = job.state === 'cancel' || (job.state === 'canceling' && at - job.cancelRequestedAt < 60_000);
    finishJob(data, cancelled ? 'cancelled' : job.state === 'error' ? 'error' : 'unconfirmed', at);
    return;
  }
  if (file && !sameJobFile(file, job.file)) return;
  observeSpoolChanges(job.filamentPlan, slots);
  // Save status transitions and percentage changes, without writing on every poll.
  const nextProgress = progress ?? job.progress ?? null;
  if (addEvent(job, state, at, error || undefined) || job.progress !== nextProgress) {
    Object.assign(job, { state, progress: nextProgress, elapsed: elapsed ?? job.elapsed, updatedAt: at });
  }
}
