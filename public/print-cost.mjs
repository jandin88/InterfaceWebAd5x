const positive = value => Number.isFinite(value) && value > 0;
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;

export function estimatePrintCosts({ weight, time }, { filamentPriceCentsPerKg, energy }) {
  const filamentCents = positive(weight) && nonnegativeInteger(filamentPriceCentsPerKg)
    ? Math.round(weight * filamentPriceCentsPerKg / 1000) : null;
  const kwh = positive(time) && positive(energy?.watts) ? time * energy.watts / 3_600_000 : null;
  const energyCents = kwh !== null && nonnegativeInteger(energy.centsPerKwh) ? Math.round(kwh * energy.centsPerKwh) : null;
  const totalCents = filamentCents === null || energyCents === null ? null : filamentCents + energyCents;
  return { filamentCents, kwh, energyCents, totalCents };
}

const fileBasename = name => name.split(/[\\/]/).at(-1);
const statesWithLiveTime = new Set(['printing', 'pause', 'paused', 'pausing']);

export function currentPrintInputs(printer, files) {
  let model = files.find(file => file.name === printer.file);
  if (!model) {
    const name = fileBasename(printer.file);
    const matches = files.filter(file => fileBasename(file.name) === name);
    if (matches.length === 1) model = matches[0];
  }
  const liveTime = statesWithLiveTime.has(printer.state) && Number.isFinite(printer.elapsed) && printer.elapsed >= 0 && positive(printer.remaining)
    ? printer.elapsed + printer.remaining : null;
  return { weight: model?.weight ?? null, time: positive(model?.time) ? model.time : liveTime };
}
