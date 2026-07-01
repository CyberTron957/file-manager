// Types matching the Rust backend structs

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified: number; // Unix timestamp in seconds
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

export type SortCol = 'name' | 'size' | 'modified';
export type SortDir = 'asc' | 'desc';
export type ViewMode = 'details' | 'icons' | 'list';
