export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified: number;
  ext: string;
  is_hidden: boolean;
  is_symlink: boolean;
}

export interface DirListing {
  path: string;
  entries: FileEntry[];
}

export interface QuickLocation {
  name: string;
  path: string;
  icon: string;
}

export interface ItemInfo {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified: number;
  created: number;
  permissions: string;
  ext: string;
}

export type SortCol = 'name' | 'size' | 'modified' | 'kind';
export type SortDir = 'asc' | 'desc';
export type ViewMode = 'details' | 'icons' | 'list';

export interface ColumnWidths {
  size: number;
  modified: number;
}

export interface TransferError {
  path: string;
  error: string;
}

export interface TransferResult {
  /** Destination paths that were successfully written. */
  moved: string[];
  failed: TransferError[];
}

export interface TextPreview {
  content: string;
  truncated: boolean;
  is_binary: boolean;
  line_count: number;
  total_size: number;
  /** mtime at read time; the token used for save conflict detection. */
  modified: number;
}

/** Discriminated by `status`, matching the Rust `SaveOutcome` enum. */
export type SaveOutcome =
  | { status: 'saved'; modified: number; size: number }
  | { status: 'conflict'; disk_modified: number };

export interface Toast {
  id: string;
  message: string;
  type: 'success' | 'error' | 'info';
}

export interface ContextMenuState {
  x: number;
  y: number;
  targetPath: string | null; // null = background right-click
}
