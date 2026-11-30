// Sentinel Core · Web Worker host for the compute engine (module worker).
import { createEngine } from './engine.js';

const engine = createEngine();

self.onmessage = async (event) => {
  const { id, type, payload } = event.data || {};
  try {
    const result = await engine.handle({ type, payload }, (progress) => self.postMessage({ id, progress }));
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
};
