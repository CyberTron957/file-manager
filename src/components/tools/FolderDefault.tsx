import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

const FILES = 'com.pradhyun.files';
const FINDER = 'com.apple.finder';

export function FolderDefault() {
  const [current, setCurrent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (busy) return;
    let active = true;
    const refresh = () => {
      void invoke<string>('default_folder_app').then(
        id => { if (active) setCurrent(id); },
        e => { if (active) setError(String(e)); },
      );
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { active = false; window.removeEventListener('focus', refresh); };
  }, [busy]);

  async function change(files: boolean) {
    setError('');
    setBusy(true);
    try {
      setCurrent(await invoke<string>('default_folder_app', { files }));
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const name = current === FILES ? 'Files' : current === FINDER ? 'Finder' : current;
  return (
    <div className="set-row">
      <div className="set-row-text">
        <div className="set-label" role="status">
          {busy ? 'Waiting for macOS…' : name ? `Folders open in ${name}` : 'Default folder app'}
        </div>
        <div className="set-row-hint">Finder still manages the desktop.</div>
        {error && <div className="set-row-hint" role="alert">{error}</div>}
      </div>
      <div className="set-control set-inline">
        {current !== FILES && <button type="button" className="btn btn-ghost btn-sm"
          disabled={busy} onClick={() => change(true)}>Make Files default</button>}
        {current !== FINDER && <button type="button" className="btn btn-ghost btn-sm"
          disabled={busy} onClick={() => change(false)}>Restore Finder</button>}
      </div>
    </div>
  );
}
