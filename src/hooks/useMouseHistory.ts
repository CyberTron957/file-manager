import { useEffect } from 'react';
import { useAppStore } from '../store';

/** Route the mouse's Back/Forward buttons to the active pane's folder history. */
export function useMouseHistory() {
  useEffect(() => {
    const handle = (event: MouseEvent) => {
      if (event.button !== 3 && event.button !== 4) return;

      // Capture both halves of the click so side buttons don't act on a row
      // or trigger Wry's default web-page history on mouseup. Wry on macOS
      // synthesizes down/up, but not auxclick, so only mouseup navigates.
      event.preventDefault();
      event.stopPropagation();
      if (event.type !== 'mouseup' || document.querySelector('.modal-backdrop')) return;

      const pane = useAppStore.getState();
      if (event.button === 3) pane.goBack();
      else pane.goForward();
    };

    const events = ['mousedown', 'mouseup', 'auxclick'] as const;
    for (const type of events) window.addEventListener(type, handle, true);
    return () => {
      for (const type of events) window.removeEventListener(type, handle, true);
    };
  }, []);
}
