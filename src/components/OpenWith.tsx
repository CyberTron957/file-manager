import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

/** One app Launch Services offers for a file (`apps_for_file`). */
export interface AppChoice {
  name: string;
  path: string;
  is_default: boolean;
}

/**
 * Apps per file extension rarely change while the app runs, and the menu is
 * opened over and over on the same kinds of file — so answers are cached by
 * path, and the first lookup starts as soon as the context menu opens (not
 * when the submenu does) so the list is usually there before the pointer is.
 */
const appsCache = new Map<string, Promise<AppChoice[]>>();

export function appsFor(path: string): Promise<AppChoice[]> {
  let p = appsCache.get(path);
  if (!p) {
    p = invoke<AppChoice[]>('apps_for_file', { path }).then(
      list => (Array.isArray(list) ? list : []),
      () => [],
    );
    appsCache.set(path, p);
    // Forget it after a while: a newly installed app should show up.
    setTimeout(() => appsCache.delete(path), 60_000);
  }
  return p;
}

/** `null` while loading. */
export function useAppsFor(path: string | null): AppChoice[] | null {
  const [state, setState] = useState<{ path: string; apps: AppChoice[] } | null>(null);
  useEffect(() => {
    if (!path) return;
    let dead = false;
    void appsFor(path).then(apps => { if (!dead) setState({ path, apps }); });
    return () => { dead = true; };
  }, [path]);
  return path && state?.path === path ? state.apps : null;
}

/**
 * Menu labels: the app's name, plus where it lives when two copies share a
 * name (an old download next to the real one), so the rows can be told apart.
 */
export function appLabels(apps: AppChoice[]): string[] {
  const counts = new Map<string, number>();
  for (const a of apps) counts.set(a.name, (counts.get(a.name) ?? 0) + 1);
  return apps.map(a => {
    if ((counts.get(a.name) ?? 0) < 2) return a.name;
    const dir = a.path.split('/').slice(0, -1).join('/').replace(/^\/Users\/[^/]+/, '~') || '/';
    return `${a.name} — ${dir}`;
  });
}

const iconCache = new Map<string, Promise<string | null>>();

function iconUrl(appPath: string): Promise<string | null> {
  let p = iconCache.get(appPath);
  if (!p) {
    p = invoke<ArrayBuffer>('thumbnail', { path: appPath, size: 32 })
      .then(buf => {
        const b = new Uint8Array(buf);
        const type = b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : 'image/png';
        return URL.createObjectURL(new Blob([buf], { type }));
      })
      .catch(() => null);
    iconCache.set(appPath, p);
  }
  return p;
}

/** The app's own icon, from the same Quick Look thumbnailer as file icons. */
export function AppIcon({ path }: { path: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let dead = false;
    void iconUrl(path).then(u => { if (!dead) setUrl(u); });
    return () => { dead = true; };
  }, [path]);
  return url
    ? <img className="ctx-app-icon" src={url} alt="" draggable={false} />
    : <span className="ctx-app-icon" aria-hidden="true" />;
}
