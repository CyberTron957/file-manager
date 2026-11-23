import { describe, it, expect, beforeEach, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => {}) }));

import { useAppStore } from './index';

const pristine = useAppStore.getState();

describe('trashDupes', () => {
  beforeEach(() => {
    invoke.mockReset();
    useAppStore.setState(pristine, true);
    useAppStore.setState({
      dupesOpen: true,
      dupeGroups: [{ size: 5, paths: ['/d/a', '/d/b', '/d/c'] }],
      dupeChecked: new Set(['/d/b', '/d/c']),
    });
  });

  it('closes the window once no duplicates are left', async () => {
    invoke.mockImplementation(async (cmd: string, args: any) =>
      cmd === 'trash_items' ? args.paths.map((p: string) => [p, `/Trash/${p}`]) : null);
    await useAppStore.getState().trashDupes();
    const s = useAppStore.getState();
    expect(s.dupesOpen).toBe(false);
    expect(s.dupesTrashing).toBe(false);
    expect(s.toasts.at(-1)).toMatchObject({ type: 'success' });
  });

  it('ignores a second click while the first move is still running', async () => {
    let release!: () => void;
    invoke.mockImplementation((cmd: string, args: any) =>
      cmd === 'trash_items'
        ? new Promise(r => { release = () => r(args.paths.map((p: string) => [p, p])); })
        : Promise.resolve(null));
    const first = useAppStore.getState().trashDupes();
    await useAppStore.getState().trashDupes();
    release();
    await first;
    expect(invoke.mock.calls.filter(c => c[0] === 'trash_items')).toHaveLength(1);
    expect(useAppStore.getState().toasts.some(t => t.type === 'error')).toBe(false);
  });

  it('keeps the window open while other groups remain', async () => {
    useAppStore.setState({
      dupeGroups: [
        { size: 5, paths: ['/d/a', '/d/b'] },
        { size: 9, paths: ['/d/x', '/d/y'] },
      ],
      dupeChecked: new Set(['/d/b']),
    });
    invoke.mockImplementation(async (cmd: string, args: any) =>
      cmd === 'trash_items' ? args.paths.map((p: string) => [p, p]) : null);
    await useAppStore.getState().trashDupes();
    const s = useAppStore.getState();
    expect(s.dupesOpen).toBe(true);
    expect(s.dupeGroups).toEqual([{ size: 9, paths: ['/d/x', '/d/y'] }]);
  });
});
