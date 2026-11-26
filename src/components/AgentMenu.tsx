import { useEffect, useRef } from 'react';
import { useAppStore } from '../store';
import { useMenuKeyboard } from '../hooks/useMenuKeyboard';

/**
 * The toolbar "Agent" dropdown: launch a coding agent at the current
 * directory, open a bare terminal, or manage launch profiles.
 */
export function AgentMenu() {
  const {
    agentMenuOpen, setAgentMenuOpen,
    agentProfiles, terminals, launchAgent, openTerminalAt,
    currentPath, preferredTerminal, setPreferredTerminal, profileInstalled,
  } = useAppStore();
  const menuRef = useRef<HTMLDivElement>(null);
  useMenuKeyboard(menuRef, agentMenuOpen, { focusFirst: true, label: 'Run agent or open terminal' });

  useEffect(() => {
    if (!agentMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      // The toggle button lives inside .agent-anchor too — without this the
      // outside-mousedown closes the menu and the click immediately
      // reopens it, making the button a no-op.
      if ((e.target as HTMLElement).closest('.agent-anchor')) return;
      setAgentMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation(); // closing the menu isn't also "clear the selection"
      setAgentMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [agentMenuOpen]);

  if (!agentMenuOpen) return null;

  const act = (fn: () => void) => () => { fn(); setAgentMenuOpen(false); };

  return (
    <div ref={menuRef} className="agent-menu" onContextMenu={e => e.preventDefault()}>
      <div className="ctx-label">Run agent here</div>
      {agentProfiles.length === 0 && (
        <div className="ctx-item disabled">No profiles — add one below</div>
      )}
      {agentProfiles.map(p => {
        const installed = profileInstalled(p);
        return (
          <div
            key={p.id}
            className="ctx-item"
            onClick={act(() => void launchAgent(p.id))}
            title={`${p.command} — ${installed ? 'on PATH' : 'not found on PATH'}`}
          >
            <span className={`agent-dot${installed ? ' on' : ''}`} />
            {p.name}
            <span className="ctx-shortcut">{p.command}</span>
          </div>
        );
      })}

      <div className="ctx-separator" />
      <div className="ctx-label">Open terminal here</div>
      {terminals.map(t => (
        <div
          key={t.id}
          className="ctx-item"
          onClick={act(() => void openTerminalAt(currentPath, t.id))}
          title={t.supports_command ? t.id : `${t.name} (can't run commands)`}
        >
          <span className="ctx-item-icon">
            {preferredTerminal === t.id && (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>
            )}
          </span>
          {t.name}
          <span
            className="ctx-shortcut agent-set-default"
            title="Set as preferred terminal"
            onClick={e => {
              e.stopPropagation();
              setPreferredTerminal(preferredTerminal === t.id ? 'auto' : t.id);
              setAgentMenuOpen(false);
            }}
          >
            {preferredTerminal === t.id ? 'default' : 'set default'}
          </span>
        </div>
      ))}

      <div className="ctx-separator" />
      <div className="ctx-item" onClick={act(() => useAppStore.getState().openToolModal({ kind: 'settings', tab: 'terminal' }))}>
        <span className="ctx-item-icon">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/></svg>
        </span>
        Customize profiles…
      </div>
    </div>
  );
}
