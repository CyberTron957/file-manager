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

export type SortCol = 'name' | 'size' | 'modified';
export type SortDir = 'asc' | 'desc';
export type ViewMode = 'details' | 'icons' | 'list';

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
