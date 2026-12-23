/* How far along the current sheet sync is, for the controls that show it.

   Kept outside DataContext on purpose: each step would otherwise re-render
   every useData() consumer, including the few-thousand-row transactions table,
   just to move a 3px bar. Only the sync controls subscribe to this. */

// A sync can finish in under 200ms, which reads as the button doing nothing.
export const MIN_VISIBLE_MS = 800;
export const DONE_VISIBLE_MS = 2500;

const IDLE = { phase: 'idle', done: 0, total: 0, error: null };

let state = IDLE; // phase: 'idle' | 'busy' | 'done' | 'error'
let startedAt = 0;
let timer = null;
const listeners = new Set();

function set(next) {
  state = next;
  listeners.forEach(fn => fn());
}

export function subscribeSync(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const getSyncProgress = () => state;

export function startSync(total) {
  clearTimeout(timer);
  startedAt = Date.now();
  set({ phase: 'busy', done: 0, total, error: null });
}

export function stepSync() {
  if (state.phase !== 'busy') return;
  set({ ...state, done: Math.min(state.done + 1, state.total) });
}

export function finishSync(error = null) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (error) {
      // Stays up until the next attempt: the numbers on screen are still old.
      set({ ...state, phase: 'error', error });
      return;
    }
    set({ ...state, phase: 'done', done: state.total });
    timer = setTimeout(() => set(IDLE), DONE_VISIBLE_MS);
  }, Math.max(0, MIN_VISIBLE_MS - (Date.now() - startedAt)));
}
