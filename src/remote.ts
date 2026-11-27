/**
 * Servers and cloud storage, from the window's side.
 *
 * A folder on a server has a path of its own: `/@remote/<connection id>/<path
 * on the server>` (see src-tauri/src/remote). It's shaped like any absolute
 * path, so tabs, history and the file list take it as is; this file is what
 * the rest of the app asks when it needs to tell such a path apart — to show
 * the server's name instead of its id, to leave out what only works on this
 * Mac's disk (Trash, git, folder sizes, Quick Look thumbnails), or to fetch a
 * file before opening it.
 */

export const REMOTE_ROOT = '/@remote';

export type RemoteKind = 'sftp' | 'ftp' | 'ftps' | 'webdav' | 's3' | 'smb' | 'afp' | 'nfs';

/** A saved server, as `remote_connections` reports it. */
export interface RemoteConnection {
  id: string;
  name: string;
  kind: RemoteKind;
  host: string;
  port: number;
  user: string;
  path: string;
  keyFile: string;
  region: string;
  endpoint: string;
  hasSecret: boolean;
}

/** Kinds macOS mounts itself: they open as /Volumes folders, not server paths. */
export const MOUNTED_KINDS: ReadonlySet<RemoteKind> = new Set(['smb', 'afp', 'nfs']);

export const KIND_LABELS: Record<RemoteKind, string> = {
  sftp: 'SFTP',
  smb: 'SMB',
  webdav: 'WebDAV',
  s3: 'S3',
  ftp: 'FTP',
  ftps: 'FTPS',
  nfs: 'NFS',
  afp: 'AFP',
};

export function isRemote(path: string | null | undefined): boolean {
  return !!path && (path === REMOTE_ROOT || path.startsWith(REMOTE_ROOT + '/'));
}

/** `/@remote/pi/home/pi` → `{ id: 'pi', inner: '/home/pi' }`. */
export function remoteSplit(path: string): { id: string; inner: string } | null {
  if (!path.startsWith(REMOTE_ROOT + '/')) return null;
  const rest = path.slice(REMOTE_ROOT.length + 1);
  const i = rest.indexOf('/');
  const id = i < 0 ? rest : rest.slice(0, i);
  if (!id) return null;
  const inner = (i < 0 ? '' : rest.slice(i)).replace(/\/+$/, '');
  return { id, inner: inner || '/' };
}

/** The top of a path's place: the connection's root for server paths, else '/'. */
export function placeRoot(path: string): string {
  const r = remoteSplit(path);
  return r ? `${REMOTE_ROOT}/${r.id}` : '/';
}

/** Whether two paths are on different places (this Mac, or which server). */
export function crossesPlaces(a: string, b: string): boolean {
  return placeRoot(a) !== placeRoot(b);
}

/** The name to show for the last part of a path (a server's root shows its name). */
export function displayName(path: string, connections: RemoteConnection[]): string {
  const r = remoteSplit(path);
  if (r && r.inner === '/') return connections.find(c => c.id === r.id)?.name ?? r.id;
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * Breadcrumbs for a server path: the server first (by name), then the
 * folders below it. Each crumb carries the path it opens.
 */
export function remoteCrumbs(path: string, connections: RemoteConnection[]): { label: string; path: string }[] | null {
  const r = remoteSplit(path);
  if (!r) return null;
  const root = `${REMOTE_ROOT}/${r.id}`;
  const out = [{ label: connections.find(c => c.id === r.id)?.name ?? r.id, path: root }];
  let at = root;
  for (const part of r.inner.split('/').filter(Boolean)) {
    at = `${at}/${part}`;
    out.push({ label: part, path: at });
  }
  return out;
}

/** A path as people read it: "Raspberry Pi › home › pi" for a server path, else the path. */
export function readablePath(path: string, connections: RemoteConnection[]): string {
  const crumbs = remoteCrumbs(path, connections);
  return crumbs ? crumbs.map(c => c.label).join(' › ') : path;
}

/** What an SFTP connection's error asks for: a first-time host key, or a changed one. */
export function hostKeyQuestion(error: string): { kind: 'unknown' | 'changed'; fingerprint: string } | null {
  const m = /^(unknown|changed)-host-key (\S+)/.exec(error);
  return m ? { kind: m[1] as 'unknown' | 'changed', fingerprint: m[2] } : null;
}

/** Biggest file fetched from a server just to preview it. */
export const REMOTE_PREVIEW_MAX = 25 * 1024 * 1024;
