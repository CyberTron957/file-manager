import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PreviewFooter, type PreviewFooterProps } from './PreviewFooter';

function setup(over: Partial<PreviewFooterProps> = {}) {
  const props: PreviewFooterProps = {
    language: 'Rust',
    lineCount: 42,
    cursor: null,
    dirty: false,
    truncated: false,
    onFind: vi.fn(),
    onGoToLine: vi.fn(),
    ...over,
  };
  render(<PreviewFooter {...props} />);
  return props;
}

describe('PreviewFooter', () => {
  it('shows the line count before the cursor has reported a position', () => {
    setup({ lineCount: 42 });
    expect(screen.getByText('42 lines')).toBeInTheDocument();
  });

  it('uses singular wording for a one-line file', () => {
    setup({ lineCount: 1 });
    expect(screen.getByText('1 line')).toBeInTheDocument();
  });

  it('shows the cursor position once known', () => {
    setup({ cursor: { line: 12, col: 5, selected: 0 } });
    expect(screen.getByText('Ln 12, Col 5')).toBeInTheDocument();
    expect(screen.queryByText('42 lines')).not.toBeInTheDocument();
  });

  it('reports the selection size only when something is selected', () => {
    setup({ cursor: { line: 3, col: 1, selected: 0 } });
    expect(screen.queryByText(/selected/)).not.toBeInTheDocument();
  });

  it('shows how many characters are selected', () => {
    setup({ cursor: { line: 3, col: 1, selected: 17 } });
    expect(screen.getByText('17 selected')).toBeInTheDocument();
  });

  it('names the language the editor reported', () => {
    setup({ language: 'Rust' });
    expect(screen.getByText('Rust')).toBeInTheDocument();
  });

  // The editor reports 'Plain Text' for unknown types; the footer just shows it.
  it('shows whatever label it is given', () => {
    setup({ language: 'Plain Text' });
    expect(screen.getByText('Plain Text')).toBeInTheDocument();
  });

  it('renders nothing for the language before the editor has mounted', () => {
    setup({ language: '' });
    expect(screen.queryByText('Rust')).not.toBeInTheDocument();
  });

  it('states the encoding the reader used', () => {
    setup();
    expect(screen.getByText('UTF-8')).toBeInTheDocument();
  });

  it('badges an unsaved buffer', () => {
    setup({ dirty: true });
    expect(screen.getByText('Modified')).toBeInTheDocument();
  });

  it('shows no Modified badge when clean', () => {
    setup({ dirty: false });
    expect(screen.queryByText('Modified')).not.toBeInTheDocument();
  });

  it('badges a partially loaded file', () => {
    setup({ truncated: true });
    expect(screen.getByText('Partial')).toBeInTheDocument();
  });

  it('opens find from the button', async () => {
    const props = setup();
    await userEvent.click(screen.getByRole('button', { name: /find/i }));
    expect(props.onFind).toHaveBeenCalledOnce();
  });

  it('opens go-to-line from the position button', async () => {
    const props = setup({ cursor: { line: 8, col: 2, selected: 0 } });
    await userEvent.click(screen.getByRole('button', { name: 'Ln 8, Col 2' }));
    expect(props.onGoToLine).toHaveBeenCalledOnce();
  });

  // The titles must match CodeMirror's own searchKeymap, or they teach the
  // user shortcuts that do nothing.
  it('advertises the shortcuts the editor actually binds', () => {
    setup();
    expect(screen.getByRole('button', { name: /find/i })).toHaveAttribute(
      'title', 'Find and replace (⌘F)'
    );
    expect(screen.getByRole('button', { name: '42 lines' })).toHaveAttribute(
      'title', 'Go to line (⌘⌥G)'
    );
  });
});
