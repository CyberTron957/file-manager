import { useAppStore } from '../store';
import type { Toast } from '../types';

export function ToastContainer() {
  const { toasts, dismissToast } = useAppStore();

  // Always mounted: a live region only announces changes made *after* it is
  // in the document, so mounting it with the first toast reads nothing.
  return (
    <div className="toast-container" role="status" aria-live="polite">
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} onDismiss={() => dismissToast(t.id)} />
      ))}
    </div>
  );
}

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  return (
    // Errors interrupt; everything else waits its turn.
    <div
      className={`toast ${toast.type}`}
      onClick={onDismiss}
      title="Click to dismiss"
      role={toast.type === 'error' ? 'alert' : undefined}
    >
      {toast.message}
    </div>
  );
}
