export function activeDispatches(state) {
  const history = Array.isArray(state.history) ? state.history : [];
  return [state.lead, ...history, state.child, ...Object.values(state.batch?.peers ?? {})]
    .filter(item => item && typeof item.dispatch === 'string');
}
