import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAppStore } from '../../store';
import { Modal } from './Modal';
import { hostKeyQuestion, KIND_LABELS, MOUNTED_KINDS, type RemoteConnection, type RemoteKind } from '../../remote';
import '../../styles/remote.css';

/** The kinds in the order the dialog offers them: most used first. */
const KINDS: RemoteKind[] = ['sftp', 'smb', 'webdav', 's3', 'ftp', 'nfs', 'afp'];

const ABOUT: Record<RemoteKind, string> = {
  sftp: 'Files over SSH: Linux servers, a Raspberry Pi, web hosts.',
  smb: 'Windows shares and most NAS boxes. macOS connects it, and it opens under Locations.',
  webdav: 'Nextcloud, ownCloud, Synology, Box, pCloud, Koofr and other WebDAV folders.',
  s3: 'Amazon S3, or a service with the same API: Cloudflare R2, Backblaze B2, Wasabi, MinIO…',
  ftp: 'Older web hosts and devices. Turn on encryption if the server offers it.',
  ftps: 'Older web hosts and devices. Turn on encryption if the server offers it.',
  nfs: 'Unix file shares. macOS connects it, and it opens under Locations.',
  afp: 'Older Macs and Time Capsules. macOS connects it, and it opens under Locations.',
};

const DEFAULT_PORT: Partial<Record<RemoteKind, number>> = { sftp: 22, ftp: 21, ftps: 21 };

interface Opened { connection: RemoteConnection; path: string }

function blank(kind: RemoteKind): RemoteConnection {
  return { id: '', name: '', kind, host: '', port: 0, user: '', path: '', keyFile: '', region: '', endpoint: '', hasSecret: false };
}

/**
 * Connect to Server: SFTP, SMB, WebDAV, S3, FTP, NFS and AFP. Connecting
 * saves the server in the sidebar (only once it worked); its password goes
 * in the Keychain. `edit` opens a saved server to change or remove it, and
 * `error` says why it last failed (a host key to confirm, a password that
 * stopped working).
 */
export function ConnectServerModal({ edit, error: initialError, onClose }: { edit?: string; error?: string; onClose: () => void }) {
  const remotes = useAppStore(s => s.remotes);
  const saved = useMemo(() => remotes.find(r => r.id === edit), [remotes, edit]);
  const [c, setC] = useState<RemoteConnection>(() => saved ? { ...saved } : blank('sftp'));
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const set = (patch: Partial<RemoteConnection>) => { setC(prev => ({ ...prev, ...patch })); setError(null); };
  // A dialog window starts with no servers loaded: load them, then fill in the one being edited.
  useEffect(() => { if (edit) void useAppStore.getState().loadRemotes(); }, [edit]);
  useEffect(() => { if (saved) setC(prev => (prev.id ? prev : { ...saved })); }, [saved]);

  const kind = c.kind;
  const ftpLike = kind === 'ftp' || kind === 'ftps';
  const mounted = MOUNTED_KINDS.has(kind);
  const question = error ? hostKeyQuestion(error) : null;
  const keepsSecret = !!saved?.hasSecret && secret === '';

  const ready = kind === 's3'
    ? !!c.user.trim() && (!!secret || !!saved?.hasSecret)
    : !!c.host.trim();

  const connect = async (trust?: string) => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await invoke<Opened>('remote_open', {
        conn: { ...c, port: Number(c.port) || 0 },
        secret: secret === '' ? null : secret,
        trust: trust ?? null,
      });
      // Going there first: from a dialog window, that's what tells the file window to follow.
      void useAppStore.getState().navigate(res.path);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!saved) return;
    await useAppStore.getState().forgetRemote(saved.id);
    onClose();
  };

  const input = (props: React.InputHTMLAttributes<HTMLInputElement>) => (
    <input className="modal-input" spellCheck={false} autoCapitalize="off" autoCorrect="off" {...props} />
  );
  const row = (label: string, control: React.ReactNode, hint?: string) => (
    <label className="cs-row">
      <span className="cs-label">{label}</span>
      <span className="cs-control">{control}{hint && <span className="cs-hint">{hint}</span>}</span>
    </label>
  );

  const passwordField = (label: string, placeholder: string) => row(label, input({
    type: 'password',
    value: secret,
    placeholder: keepsSecret ? 'Saved. Type to change it' : placeholder,
    autoComplete: 'off',
    onChange: e => { setSecret(e.target.value); setError(null); },
  }));

  return (
    <Modal
      title={saved ? `Edit “${saved.name}”` : 'Connect to Server'}
      onClose={onClose}
      size="md"
      className="cs-modal"
      footer={<>
        {saved && <button className="btn btn-ghost danger cs-remove" onClick={() => void remove()}>Remove</button>}
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={!ready || busy} onClick={() => void connect()}>
          {busy ? 'Connecting…' : 'Connect'}
        </button>
      </>}
    >
      <form className="cs-form" onSubmit={e => { e.preventDefault(); void connect(); }}>
        <div className="cs-kinds" role="radiogroup" aria-label="Kind of server">
          {KINDS.map(k => {
            const on = k === kind || (k === 'ftp' && kind === 'ftps');
            return (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={on}
                className={`cs-kind${on ? ' on' : ''}`}
                onClick={() => set({ kind: k, port: 0 })}
              >
                {KIND_LABELS[k]}
              </button>
            );
          })}
        </div>
        <p className="cs-about">{ABOUT[kind]}</p>

        <div className="cs-fields">
          {kind === 's3' ? <>
            {row('Access key ID', input({ value: c.user, autoFocus: true, onChange: e => set({ user: e.target.value }) }))}
            {passwordField('Secret key', '')}
            {row('Bucket', input({ value: c.path, placeholder: 'All buckets', onChange: e => set({ path: e.target.value }) }))}
            {row('Region', input({ value: c.region, placeholder: c.endpoint ? 'auto' : 'us-east-1', onChange: e => set({ region: e.target.value }) }))}
            {row('Endpoint', input({ value: c.endpoint, placeholder: 'Empty for Amazon S3', onChange: e => set({ endpoint: e.target.value }) }),
              'For other services, e.g. https://<account>.r2.cloudflarestorage.com')}
          </> : kind === 'webdav' ? <>
            {row('Address', input({ value: c.host, autoFocus: true, placeholder: 'https://cloud.example.com/remote.php/dav/files/me', onChange: e => set({ host: e.target.value }) }))}
            {row('User', input({ value: c.user, onChange: e => set({ user: e.target.value }) }))}
            {passwordField('Password', '')}
          </> : <>
            <label className="cs-row">
              <span className="cs-label">Server</span>
              <span className="cs-control cs-host">
                <input className="modal-input" spellCheck={false} autoCapitalize="off" autoCorrect="off" autoFocus value={c.host}
                  placeholder={kind === 'nfs' ? 'server.local' : kind === 'sftp' ? 'example.com or 192.168.1.20' : 'nas.local'}
                  onChange={e => set({ host: e.target.value })} />
                {!mounted && (
                  <input className="modal-input cs-port" inputMode="numeric" aria-label="Port" value={c.port || ''}
                    placeholder={String(DEFAULT_PORT[kind] ?? '')}
                    onChange={e => set({ port: Number(e.target.value.replace(/\D/g, '')) || 0 })} />
                )}
              </span>
            </label>
            {kind !== 'nfs' && row('User', input({
              value: c.user,
              placeholder: ftpLike ? 'Empty for anonymous' : mounted ? 'Empty: macOS asks' : '',
              onChange: e => set({ user: e.target.value }),
            }))}
            {kind !== 'nfs' && passwordField(kind === 'sftp' && c.keyFile ? 'Passphrase' : 'Password',
              kind === 'sftp' ? 'Or leave empty to use your SSH keys' : mounted ? 'Empty: macOS asks' : '')}
            {kind === 'sftp' && row('Key file', input({ value: c.keyFile, placeholder: '~/.ssh/id_ed25519 (optional)', onChange: e => set({ keyFile: e.target.value }) }))}
            {row(mounted ? 'Share' : 'Folder', input({
              value: c.path,
              placeholder: mounted ? 'Empty: choose one after connecting' : 'Empty: your home folder',
              onChange: e => set({ path: e.target.value }),
            }))}
            {ftpLike && (
              <label className="cs-row cs-check">
                <span className="cs-label" />
                <span className="cs-control">
                  <input type="checkbox" checked={kind === 'ftps'} onChange={e => set({ kind: e.target.checked ? 'ftps' : 'ftp' })} />
                  Encrypt the connection (FTPS)
                </span>
              </label>
            )}
          </>}
          {row('Name', input({ value: c.name, placeholder: 'Shown in the sidebar', onChange: e => set({ name: e.target.value }) }))}
        </div>

        {question?.kind === 'unknown' && (
          <div className="cs-trust" role="alert">
            <b>First time connecting to {c.host}</b>
            <p>Its key fingerprint is <code>{question.fingerprint}</code>. If you know the server's fingerprint, check that it matches; then this Mac will remember it.</p>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void connect(question.fingerprint)}>
              {busy ? 'Connecting…' : 'Trust and Connect'}
            </button>
          </div>
        )}
        {question?.kind === 'changed' && (
          <div className="cs-error" role="alert">
            <b>The server's key has changed</b>
            <p>It's now <code>{question.fingerprint}</code>. Someone could be intercepting the connection. If the server was reinstalled, remove its old line from ~/.ssh/known_hosts and connect again.</p>
          </div>
        )}
        {error && !question && <div className="cs-error" role="alert">{error}</div>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/** Servers have no Trash: deleting there is for good, so it always asks. */
export function ConfirmDeleteModal({ paths, onClose }: { paths: string[]; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const names = paths.map(p => p.split('/').filter(Boolean).pop() ?? p);
  const run = async () => {
    setBusy(true);
    await useAppStore.getState().deleteRemote(paths);
    onClose();
  };
  return (
    <Modal
      title={paths.length === 1 ? `Delete “${names[0]}”?` : `Delete ${paths.length} items?`}
      onClose={onClose}
      size="sm"
      className="cs-modal"
      note={<b className="hash-miss">Servers have no Trash. This can't be undone.</b>}
      footer={<>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary danger" autoFocus disabled={busy} onClick={() => void run()}>{busy ? 'Deleting…' : 'Delete'}</button>
      </>}
    >
      {paths.length > 1 && (
        <ul className="cs-delete-list">
          {names.slice(0, 8).map((n, i) => <li key={i}>{n}</li>)}
          {names.length > 8 && <li>and {names.length - 8} more</li>}
        </ul>
      )}
    </Modal>
  );
}
