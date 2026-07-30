import '@testing-library/jest-dom/vitest';
import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

/**
 * Node 25 ships an experimental built-in `localStorage` global that shadows
 * jsdom's and, without `--localstorage-file`, exposes none of the Storage
 * methods. The store persists view settings through localStorage, so tests
 * need a working implementation. Installing our own keeps the suite
 * independent of Node's still-changing web-storage behaviour.
 */
class MemoryStorage implements Storage {
  #map = new Map<string, string>();

  get length(): number {
    return this.#map.size;
  }

  key(index: number): string | null {
    return [...this.#map.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    return this.#map.get(String(key)) ?? null;
  }

  setItem(key: string, value: string): void {
    this.#map.set(String(key), String(value));
  }

  removeItem(key: string): void {
    this.#map.delete(String(key));
  }

  clear(): void {
    this.#map.clear();
  }
}

function installStorage(name: 'localStorage' | 'sessionStorage') {
  const storage = new MemoryStorage();
  for (const target of [globalThis, window] as unknown as Record<string, unknown>[]) {
    Object.defineProperty(target, name, {
      value: storage,
      configurable: true,
      writable: true,
    });
  }
}

installStorage('localStorage');
installStorage('sessionStorage');

// jsdom implements neither of these, and both are used by the virtualized
// file list. Without them, any component test touching FileList throws.
if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function scrollIntoView() {};
}

/**
 * jsdom does not implement `PointerEvent`. Testing Library falls back to plain
 * `Event`, which silently discards `clientX` and `button` — so a simulated drag
 * would report no movement. Extending `MouseEvent` keeps those coordinates and
 * adds the pointer-specific fields the resize handles read.
 */
if (!globalThis.PointerEvent) {
  class PointerEventPolyfill extends MouseEvent implements PointerEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    readonly isPrimary: boolean;
    readonly width: number;
    readonly height: number;
    readonly pressure: number;
    readonly tangentialPressure: number;
    readonly tiltX: number;
    readonly tiltY: number;
    readonly twist: number;
    readonly altitudeAngle: number;
    readonly azimuthAngle: number;

    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 1;
      this.pointerType = params.pointerType ?? 'mouse';
      this.isPrimary = params.isPrimary ?? true;
      this.width = params.width ?? 1;
      this.height = params.height ?? 1;
      this.pressure = params.pressure ?? 0.5;
      this.tangentialPressure = params.tangentialPressure ?? 0;
      this.tiltX = params.tiltX ?? 0;
      this.tiltY = params.tiltY ?? 0;
      this.twist = params.twist ?? 0;
      this.altitudeAngle = params.altitudeAngle ?? 0;
      this.azimuthAngle = params.azimuthAngle ?? 0;
    }

    getCoalescedEvents(): PointerEvent[] { return [this]; }
    getPredictedEvents(): PointerEvent[] { return []; }
  }

  for (const target of [globalThis, window] as unknown as Record<string, unknown>[]) {
    target.PointerEvent = PointerEventPolyfill;
  }
}

/**
 * jsdom does not implement pointer capture, which the split-pane resize handles
 * rely on. A minimal id-tracking stub keeps `hasPointerCapture` truthful so the
 * release path is exercised rather than skipped.
 */
if (!Element.prototype.setPointerCapture) {
  const captured = new WeakMap<Element, Set<number>>();
  Element.prototype.setPointerCapture = function setPointerCapture(id: number) {
    const ids = captured.get(this) ?? new Set<number>();
    ids.add(id);
    captured.set(this, ids);
  };
  Element.prototype.releasePointerCapture = function releasePointerCapture(id: number) {
    captured.get(this)?.delete(id);
  };
  Element.prototype.hasPointerCapture = function hasPointerCapture(id: number) {
    return captured.get(this)?.has(id) ?? false;
  };
}

/**
 * jsdom performs no layout, so these geometry APIs are absent. CodeMirror calls
 * them while measuring the selection and cursor, which logs a stack trace on
 * every render even though the tests themselves pass. Zero-size rectangles keep
 * the output readable; anything genuinely layout-dependent is not testable here
 * and is not asserted on.
 */
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = function getClientRects() {
    const list: DOMRect[] = [];
    return Object.assign(list, { item: (i: number) => list[i] ?? null }) as unknown as DOMRectList;
  };
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});
