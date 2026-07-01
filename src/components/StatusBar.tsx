import { useAppStore } from '../store';

export function StatusBar() {
  const { entries, selected, currentPath, loading } = useAppStore();

  const totalItems = entries.length;
  const selCount   = selected.size;

  const statusText = loading
    ? 'Loading…'
    : selCount > 0
      ? `${selCount} of ${totalItems} item${totalItems !== 1 ? 's' : ''} selected`
      : `${totalItems} item${totalItems !== 1 ? 's' : ''}`;

  return (
    <div className="status-bar">
      <span className="status-text">{statusText}</span>
      <span className="status-path">{currentPath}</span>
    </div>
  );
}
