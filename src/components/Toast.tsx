import { useAppStore } from '../store';
import type { Toast } from '../types';

export function ToastContainer() {
  const { toasts, dismissToast } = useAppStore();
  if (!toasts.length) return null;

  return (
    <div className="toast-container">
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} onDismiss={() => dismissToast(t.id)} />
      ))}
    </div>
  );
}

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  return (
    <div className={`toast ${toast.type}`} onClick={onDismiss} title="Click to dismiss">
      {toast.message}
    </div>
  );
}
