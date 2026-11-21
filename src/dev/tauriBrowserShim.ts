/**
 * Dev-only stand-in for Tauri's injected IPC object, so the UI can run in a
 * plain browser (e.g. under Playwright) against the real Rust backend.
 *
 * Inside the Tauri window `window.__TAURI_INTERNALS__` already exists and
 * this does nothing. In a browser it installs a replacement that forwards
 * `invoke` to the backend's HTTP bridge (src-tauri/src/browser_bridge.rs)
 * through Vite's `/__bridge` proxy, and receives backend events over SSE.
 * `@tauri-apps/api` is unchanged — it only ever talks to this object.
 *
 * Start the backend with `npm run dev:browser`, then open
 * http://localhost:1420 in any browser.
 */

const BASE = '/__bridge';

type Callback = (payload: unknown) => void;
type Listener = { event: string; handler: number };

const HINT =
  'Tauri browser bridge unreachable — start the backend with `npm run dev:browser`.';

function serializeArgs(args: unknown): string {
  // Mirrors Tauri's own serialization hook used by Channel/Resource.
  return JSON.stringify(args ?? {}, (_k, v) =>
    v && typeof v === 'object' && typeof v.__TAURI_TO_IPC_KEY__ === 'function'
      ? v.__TAURI_TO_IPC_KEY__()
      : v,
  );
}

export function installTauriBrowserShim(): void {
  const w = window as unknown as Record<string, unknown>;
  if ('__TAURI_INTERNALS__' in w) return;

  const callbacks = new Map<number, Callback>();
  const listeners = new Map<number, Listener>();
  const subscribed = new Set<string>();
  let nextCallback = 1;
  let nextListener = 1;

  const transformCallback = (cb?: Callback, once = false): number => {
    const id = nextCallback++;
    callbacks.set(id, payload => {
      if (once) callbacks.delete(id);
      cb?.(payload);
    });
    return id;
  };

  const dispatchEvent = (event: string, payload: unknown) => {
    for (const [id, l] of listeners) {
      if (l.event === event) callbacks.get(l.handler)?.({ event, id, payload });
    }
  };

  const post = (path: string, init: RequestInit = {}) =>
    fetch(BASE + path, {
      ...init,
      method: 'POST',
      headers: { 'X-Files-Bridge': '1', ...(init.headers ?? {}) },
    });

  async function forward(cmd: string, args: unknown): Promise<unknown> {
    const raw = args instanceof ArrayBuffer || ArrayBuffer.isView(args);
    let res: Response;
    try {
      res = await post(`/invoke/${encodeURIComponent(cmd)}`, {
        headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' },
        body: raw ? (args as BodyInit) : serializeArgs(args),
      });
    } catch {
      throw HINT;
    }
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('application/json')) {
      const data = await res.json();
      if (!res.ok) throw data;
      return data;
    }
    if (type.includes('application/octet-stream') && res.ok) return res.arrayBuffer();
    // Proxy errors (backend not running) and bridge-level failures are text.
    const body = await res.text();
    throw res.status === 502 || res.status === 504 || !body ? HINT : body;
  }

  async function invoke(cmd: string, args?: unknown): Promise<unknown> {
    const a = (args ?? {}) as Record<string, unknown>;
    switch (cmd) {
      case 'plugin:event|listen': {
        const event = a.event as string;
        const id = nextListener++;
        listeners.set(id, { event, handler: a.handler as number });
        if (!subscribed.has(event) && !event.startsWith('tauri://')) {
          subscribed.add(event);
          void post(`/subscribe/${encodeURIComponent(event)}`).catch(() => {});
        }
        return id;
      }
      case 'plugin:event|unlisten':
        listeners.delete(a.eventId as number);
        return null;
      case 'plugin:event|emit':
      case 'plugin:event|emit_to':
        dispatchEvent(a.event as string, a.payload);
        return null;
    }
    // Window/webview/app plugin calls would act on the hidden native window
    // (close, destroy, resize…); in the browser they're no-ops.
    if (/^plugin:(window|webview|app)\|/.test(cmd)) {
      console.debug(`[tauri-shim] ignored ${cmd}`, args);
      return null;
    }
    return forward(cmd, args);
  }

  w.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: 'main' },
      currentWebview: { windowLabel: 'main', label: 'main' },
    },
    plugins: {},
    callbacks,
    invoke,
    transformCallback,
    unregisterCallback: (id: number) => callbacks.delete(id),
    runCallback: (id: number, payload: unknown) => callbacks.get(id)?.(payload),
    convertFileSrc: (path: string) => `${BASE}/asset?path=${encodeURIComponent(path)}`,
  };
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (_event: string, id: number) => listeners.delete(id),
  };

  const events = new EventSource(`${BASE}/events`);
  events.onmessage = m => {
    try {
      const { event, payload } = JSON.parse(m.data);
      dispatchEvent(event, payload);
    } catch {
      /* ignore malformed frames */
    }
  };

  fetch(`${BASE}/health`)
    .then(r => {
      if (!r.ok) throw new Error();
      console.info('[tauri-shim] connected to backend bridge');
    })
    .catch(() => console.warn(HINT));
}

if (import.meta.env.DEV) installTauriBrowserShim();
