import type { FileTypeClass } from '../utils';

interface FileIconProps {
  type: FileTypeClass;
  size?: number;
}

const colorMap: Record<FileTypeClass, string> = {
  folder: 'var(--color-folder)',
  code:   'var(--color-code)',
  image:  'var(--color-image)',
  video:  'var(--color-video)',
  audio:  'var(--color-audio)',
  doc:    'var(--color-doc)',
  pdf:    'var(--color-pdf)',
  zip:    'var(--color-zip)',
  config: 'var(--color-config)',
  file:   'var(--color-file)',
};

export function FileIcon({ type, size = 16 }: FileIconProps) {
  const color = colorMap[type];
  const s = size;

  switch (type) {
    case 'folder':
      // Two-tone folder approximating the macOS Finder icon: darker back
      // plate with the tab, lighter front plate.
      return (
        <svg width={s} height={s} viewBox="0 0 24 24">
          <path d="M3.5 6.5C3.5 5.12 4.62 4 6 4h3.09c1.15 0 2.25.58 2.9 1.55l.56.9H18.5C19.88 6.45 21 7.57 21 8.95V10H3.5V6.5z" fill="#4E97D9" className="fi-back"/>
          <path d="M3.5 10h17v8.05c0 1.38-1.12 2.5-2.5 2.5H6c-1.38 0-2.5-1.12-2.5-2.5V10z" fill={color} className="fi-front"/>
        </svg>
      );
    case 'image':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
          <path d="M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z"/>
        </svg>
      );
    case 'video':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
          <path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/>
        </svg>
      );
    case 'audio':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
          <path d="M12 3v10.55A4 4 0 1014 17V7h4V3h-6z"/>
        </svg>
      );
    case 'code':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
          <path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/>
        </svg>
      );
    case 'doc':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
          <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM6 20V4h7v5h5v11H6z"/>
        </svg>
      );
    case 'pdf':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
          <path d="M20 2H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-8.5 7.5c0 .83-.67 1.5-1.5 1.5H9v2H7.5V7H10c.83 0 1.5.67 1.5 1.5v1zm5 2c0 .83-.67 1.5-1.5 1.5h-2.5V7H15c.83 0 1.5.67 1.5 1.5v3zm4-3H19v1h1.5V11H19v2h-1.5V7h3v1.5zM9 9.5h1v-1H9v1zM4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm10 5.5h1v-3h-1v3z"/>
        </svg>
      );
    case 'zip':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
          <path d="M20 6h-2.18c.07-.23.18-.46.18-.71C18 3.47 16.53 2 14.71 2h-.75c-.36 0-.69.13-.95.33L12 3.4l-1.01-1.06A1.46 1.46 0 0010.04 2h-.75C7.47 2 6 3.47 6 5.29c0 .25.11.48.18.71H4c-1.1 0-2 .9-2 2v11c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm-9.5-.96l1 1.06 1-1.06c.05-.04.11-.04.25-.04h.75c.41 0 .75.34.75.75s-.34.75-.75.75H10.5c-.41 0-.75-.34-.75-.75s.34-.75.75-.75h.25c.13 0 .19 0 .25.04zM13 14v2h-2v-2h-1l2-3 2 3h-1z"/>
        </svg>
      );
    case 'config':
      return (
        <svg width={s} height={s} viewBox="0 0 24 24" fill={color}>
          <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/>
        </svg>
      );
    default:
      // White document page with a folded corner, like Finder's generic icon.
      return (
        <svg width={s} height={s} viewBox="0 0 24 24">
          <path d="M13.5 2.5H6.5A1.5 1.5 0 0 0 5 4v16a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 20V8.5l-5.5-6z" fill="#FDFDFE" stroke={color} strokeWidth="1.1" strokeLinejoin="round" className="fi-page"/>
          <path d="M13.5 2.5V8.5H19l-5.5-6z" fill="#E8E9EB" stroke={color} strokeWidth="1.1" strokeLinejoin="round" className="fi-fold"/>
        </svg>
      );
  }
}
