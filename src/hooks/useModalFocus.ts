import { useEffect } from 'react';

/**
 * App-wide focus management for modal dialogs (anything rendered as
 * `.modal-backdrop > .modal`). The app has a dozen modals built by hand;
 * rather than wiring each one, this watches the DOM and gives all of them
 * the behaviour a keyboard or VoiceOver user expects of a sheet:
 *
 * - announced as a dialog, named by its `.modal-title`
 * - focus moves in when it opens (unless a field already took it)
 * - Tab / Shift-Tab cycle inside it instead of reaching the window behind
 * - Escape cancels it (the same as clicking the backdrop), and never falls
 *   through to the window's Escape (which would clear the selection)
 * - focus returns to where it was when it closes
 */

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])', 'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');

function topModal(): { backdrop: HTMLElement; modal: HTMLElement } | null {
  const backdrops = document.querySelectorAll<HTMLElement>('.modal-backdrop');
  const backdrop = backdrops[backdrops.length - 1];
  const modal = backdrop?.querySelector<HTMLElement>('.modal');
  return backdrop && modal ? { backdrop, modal } : null;
}

function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
    .filter(el => el.offsetParent !== null || el === document.activeElement);
}

let seq = 0;

/** Give the dialog its role and accessible name, once. */
function describe(modal: HTMLElement) {
  if (!modal.getAttribute('role')) modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  if (!modal.hasAttribute('aria-labelledby') && !modal.hasAttribute('aria-label')) {
    const title = modal.querySelector<HTMLElement>('.modal-title');
    if (title) {
      if (!title.id) title.id = `modal-title-${++seq}`;
      modal.setAttribute('aria-labelledby', title.id);
    }
  }
  if (!modal.hasAttribute('tabindex')) modal.tabIndex = -1;
}

/** Move focus into the dialog: its first field, else its primary button. */
function enter(modal: HTMLElement) {
  if (modal.contains(document.activeElement)) return;
  // A text field in the dialog's body, not a checkbox in its footer.
  const fields = 'input:not([disabled]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea:not([disabled]), select:not([disabled])';
  const field = modal.querySelector<HTMLElement>(`.tool-body :is(${fields})`) ?? modal.querySelector<HTMLElement>(fields);
  const primary = modal.querySelector<HTMLElement>('.btn-primary:not([disabled])');
  (field ?? primary ?? focusables(modal)[0] ?? modal).focus();
}

export function useModalFocus() {
  useEffect(() => {
    let current: HTMLElement | null = null;
    // Where focus was before the first dialog opened. One dialog replacing
    // another keeps it, so closing the last one still returns there.
    let returnTo: HTMLElement | null = null;

    const sync = () => {
      const top = topModal()?.modal ?? null;
      if (top === current) return;
      if (top && !current) {
        const prev = document.activeElement;
        returnTo = prev instanceof HTMLElement && prev !== document.body ? prev : null;
      }
      if (top) {
        describe(top);
        // After React's own autofocus and effects have run.
        requestAnimationFrame(() => { if (topModal()?.modal === top) enter(top); });
      } else {
        const target = returnTo && document.body.contains(returnTo)
          ? returnTo
          : document.querySelector<HTMLElement>('.file-list');
        returnTo = null;
        target?.focus({ preventScroll: true });
      }
      current = top;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const top = topModal();
      if (!top) return;
      const { backdrop, modal } = top;

      if (e.key === 'Tab') {
        const items = focusables(modal);
        if (!items.length) { e.preventDefault(); modal.focus(); return; }
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement as HTMLElement | null;
        const inside = active && modal.contains(active);
        if (e.shiftKey && (!inside || active === first || active === modal)) {
          e.preventDefault(); last.focus();
        } else if (!e.shiftKey && (!inside || active === last)) {
          e.preventDefault(); first.focus();
        }
        return;
      }

      if (e.key === 'Escape' && !e.defaultPrevented) {
        // An open native <select> menu or an IME composition owns Escape.
        if (e.isComposing) return;
        // A layer open inside the dialog (a page zoom) closes first, and a
        // dialog that runs its own Escape (the image editor) decides itself:
        // leave the key to their handlers instead of closing everything.
        if (modal.querySelector('[data-esc-layer]') || modal.hasAttribute('data-own-escape')) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        // Dialogs close through their backdrop's click handler; one that
        // has none (e.g. a conflict that needs an answer) stays put.
        backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      }
    };

    // Focus that lands behind the dialog (a click on the dimmed window,
    // VoiceOver jumping out) is pulled back in.
    const onFocusIn = (e: FocusEvent) => {
      const top = topModal();
      if (!top) return;
      const t = e.target as Node;
      if (top.modal.contains(t)) return;
      // Portalled popovers (menus, submenus) opened from inside are fine.
      if ((t as HTMLElement).closest?.('.context-menu, .ctx-submenu')) return;
      enter(top.modal);
    };

    const mo = new MutationObserver(sync);
    mo.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn);
    sync();
    return () => {
      mo.disconnect();
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, []);
}
