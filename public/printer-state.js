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
  ['cancelled', 'Cancelada'],
  ['completed', 'Concluída'],
  ['error', 'Erro na impressora'],
  ['unconfirmed', 'Conclusão não confirmada'],
]);

export const isCalibrating = state => state === 'calibrate_doing';
export const stateLabel = state => states.get(state) ?? (state ? `Estado da AD5X: ${state}` : 'Estado da impressora indisponível');
