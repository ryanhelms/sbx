export const eventTypes = ['status', 'probe', 'build', 'check', 'job', 'seed'];

// Keeps an event small whatever a caller passes: short strings, numbers, booleans and shallow lists.
function bounded(value, depth = 0) {
  if (typeof value === 'string') return value.slice(0, 128);
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (depth >= 3 || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) return value.slice(0, 64).map((item) => bounded(item, depth + 1) ?? null);
  return Object.fromEntries(Object.entries(value).slice(0, 16)
    .map(([key, item]) => [key.slice(0, 64), bounded(item, depth + 1)]).filter(([, item]) => item !== undefined));
}

export function createEvents() {
  const listeners = new Set();
  return {
    publish(event) {
      for (const listener of [...listeners]) {
        // An observer never decides whether a run continues.
        try {
          Promise.resolve(listener(event)).catch(() => {});
        } catch {}
      }
    },
    subscribe(listener) {
      const entry = (event) => listener(event);
      listeners.add(entry);
      return () => { listeners.delete(entry); };
    },
  };
}

// Stamps events for one run. Fields are chosen by the caller and must never carry environment values,
// arguments, URLs, passwords or response bodies.
export function runEmitter(events, { id, generation }, clock = Date.now) {
  return (type, fields) => {
    try {
      if (!eventTypes.includes(type)) return;
      const stamp = { at: new Date(clock()).toISOString(), run: id, generation, type };
      events.publish(Object.assign({ ...stamp }, bounded(fields ?? {}), stamp));
    } catch {}
  };
}
