import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { FolderDefault } from './FolderDefault';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

it('reads macOS and switches both ways only after clicks', async () => {
  let handler = 'com.apple.finder';
  vi.mocked(invoke).mockImplementation(async (_, args) => {
    if (args && 'files' in args) handler = args.files ? 'com.pradhyun.files' : 'com.apple.finder';
    return handler;
  });
  render(<FolderDefault />);
  await screen.findByText('Folders open in Finder');
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Make Files default'));
  await screen.findByText('Folders open in Files');
  fireEvent.click(screen.getByText('Restore Finder'));
  await screen.findByText('Folders open in Finder');
});

it('reports a cancelled change and retains the current app', async () => {
  vi.mocked(invoke).mockResolvedValue('com.apple.finder');
  render(<FolderDefault />);
  await screen.findByText('Folders open in Finder');
  vi.mocked(invoke).mockRejectedValueOnce('Cancelled');
  fireEvent.click(screen.getByText('Make Files default'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Cancelled');
  expect(screen.getByText('Folders open in Finder')).toBeInTheDocument();
});
