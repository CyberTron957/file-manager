import { useEffect, useLayoutEffect } from 'react';

/**
 * Keyboard and VoiceOver support for the hand-built `.context-menu` popups.
 * Their rows are plain divs with click handlers, so this layers the ARIA
 * menu pattern on top from the outside:
 *
 * - rows become `menuitem`s (focusable, disabled ones marked as such)
 * - ↑/↓/Home/End move between rows, Enter/Space activate, → opens a
 *   submenu and moves into it (← back out is handled by the submenu)
 * - Tab can't wander off into the window behind
 * - the pointer and the keyboard share one highlight: hovering focuses
 * - when the menu goes away, focus returns to where it was
 */

const ITEM = '.ctx-item';
/** Every popup that uses `.ctx-item` rows: context menus, submenus, toolbar dropdowns. */
const MENU = '.context-menu, .agent-menu';

/** Rows that belong to `menu` itself, not to a nested submenu. */
function ownItems(menu: Element): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>(ITEM)].filter(
    el => el.closest(MENU) === menu,
  );
}

function enabled(items: HTMLElement[]) {
  return items.filter(el => !el.classList.contains('disabled'));
}

/** Give a menu element and its rows their ARIA roles. Idempotent. */
export function annotateMenu(menu: HTMLElement | null, label?: string) {
  if (!menu) return;
  menu.setAttribute('role', 'menu');
  if (label && !menu.hasAttribute('aria-label')) menu.setAttribute('aria-label', label);
  if (!menu.hasAttribute('tabindex')) menu.tabIndex = -1;
  for (const el of ownItems(menu)) {
    el.setAttribute('role', 'menuitem');
    el.tabIndex = -1;
    if (el.classList.contains('disabled')) el.setAttribute('aria-disabled', 'true');
    else el.removeAttribute('aria-disabled');
  }
  for (const el of menu.querySelectorAll<HTMLElement>('.ctx-separator')) {
    if (el.closest(MENU) === menu) el.setAttribute('role', 'separator');
  }
}

function focusFirstIn(menu: Element | null | undefined) {
  if (!menu) return;
  enabled(ownItems(menu))[0]?.focus({ preventScroll: true });
}

/** The submenu a `aria-haspopup` row has portalled out, if open. */
function submenuOf(row: HTMLElement): HTMLElement | null {
  if (row.getAttribute('aria-expanded') !== 'true') return null;
  const subs = document.querySelectorAll<HTMLElement>('.ctx-submenu');
  return subs[subs.length - 1] ?? null;
}

export function useMenuKeyboard(
  menuRef: React.RefObject<HTMLElement | null>,
  open: boolean,
  opts: { focusFirst?: boolean; label?: string } = {},
) {
  // Roles on every render — the rows change with the target.
  useLayoutEffect(() => {
    if (open) annotateMenu(menuRef.current, opts.label);
  });

  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const menu = menuRef.current;
    if (opts.focusFirst) focusFirstIn(menu);
    else menu?.focus({ preventScroll: true });

    const onKeyDown = (e: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement | null;
      const inMenu = active?.closest(MENU) as HTMLElement | null;
      if (!inMenu) return;
      const items = enabled(ownItems(inMenu));
      const i = active ? items.indexOf(active) : -1;
      const row = i >= 0 ? items[i] : null;

      const move = (to: number) => {
        e.preventDefault();
        e.stopPropagation();
        items[(to + items.length) % items.length]?.focus({ preventScroll: true });
        items[(to + items.length) % items.length]?.scrollIntoView({ block: 'nearest' });
      };

      switch (e.key) {
        case 'ArrowDown': return move(i < 0 ? 0 : i + 1);
        case 'ArrowUp':   return move(i < 0 ? items.length - 1 : i - 1);
        case 'Home':      return move(0);
        case 'End':       return move(items.length - 1);
        case 'Tab':       e.preventDefault(); e.stopPropagation(); return;
        case 'ArrowRight':
        case 'Enter':
        case ' ': {
          if (!row) return;
          const hasSub = row.getAttribute('aria-haspopup') === 'menu';
          if (e.key === 'ArrowRight' && !hasSub) return;
          e.preventDefault();
          e.stopPropagation();
          row.click();
          if (hasSub) requestAnimationFrame(() => requestAnimationFrame(() => focusFirstIn(submenuOf(row))));
          return;
        }
      }
    };

    // One highlight for pointer and keyboard, as in native menus — but only
    // for a pointer that actually moves. A menu opening under a resting
    // cursor makes WebKit fire hover events, which would yank the keyboard
    // highlight away from the first row.
    let last: { x: number; y: number } | null = null;
    const onOver = (e: MouseEvent) => {
      const moved = last && (last.x !== e.screenX || last.y !== e.screenY);
      last = { x: e.screenX, y: e.screenY };
      if (!moved) return;
      const item = (e.target as HTMLElement).closest?.(ITEM) as HTMLElement | null;
      if (item && item.closest(MENU) && !item.classList.contains('disabled')) {
        item.focus({ preventScroll: true });
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousemove', onOver);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousemove', onOver);
      // Only reclaim focus the menu itself was holding — an action that
      // opened a dialog or started a rename has already moved it on.
      const now = document.activeElement;
      const lost = !now || now === document.body || (now as HTMLElement).closest?.(MENU);
      if (lost) {
        const back = prev && document.body.contains(prev) ? prev : document.querySelector<HTMLElement>('.file-list');
        back?.focus({ preventScroll: true });
      }
    };
  }, [open]);
}
