import type { FileTypeClass } from '../utils';

interface FileIconProps {
  type: FileTypeClass;
  size?: number;
}

// Draw the object, not its extension. At list sizes skip secondary seams
// and give the identifying marks more space; never scale a text label down.
function artwork(type: FileTypeClass, compact: boolean) {
  switch (type) {
    case 'folder':
      return <>
        <path fill="#397aa7" d="M2 6a2 2 0 0 1 2-2h5.2c.8 0 1.3.3 1.9.9l1.4 1.6H20a2 2 0 0 1 2 2V18H2Z" />
        <path fill="#cce9f5" d="M4 8.4h15.8v5H4z" />
        <path fill="#79c3e8" stroke="#438eb7" strokeWidth=".9" d="M2 10.4h8.2c.7 0 1.1-.1 1.6-.5l1-.8c.4-.3.8-.5 1.5-.5H22l-1 9.7c-.1 1-.8 1.7-1.9 1.7H4.6c-1 0-1.8-.7-1.9-1.7Z" />
      </>;
    case 'image':
      return <>
        <rect x="2.6" y="4" width="18.8" height="16.5" rx="2" fill="#fcf8eb" stroke="#8a9d94" />
        <rect x="4.5" y="6" width="15" height="11.7" rx=".8" fill="#a3d9ca" />
        <circle cx="8" cy="9.2" r="1.6" fill="#fff7d5" />
        <path fill="#36796b" d="m4.5 15.4 4.2-4 2.8 2.4 4.4-5 3.6 4.4v3.7q0 .8-.8.8H5.3q-.8 0-.8-.8Z" />
      </>;
    case 'video':
      return <>
        <rect x="2.6" y="8.5" width="18.8" height="12.5" rx="2" fill="#5b537e" />
        <path fill="#e0dcf2" stroke="#5b537e" d="m2.4 5.1 17.9-2.5.6 4.3L3 9.4Z" />
        <path fill="#5b537e" d="m5.3 4.7 3.1-.4-2.5 4.7-3.1.4Zm7-.9 3.1-.5-2.5 4.7-3.1.4Zm7-.9 1-.2.4 2.8-1 1.9-2.9.4Z" />
        <path fill="#fffaff" d="M10 11.8q0-.6.6-.3l5.1 2.8q.6.3 0 .7l-5.1 2.8q-.6.3-.6-.3Z" />
      </>;
    case 'audio':
      return <>
        <rect x="2.6" y="2.8" width="18.8" height="18.5" rx="2" fill="#dd9b84" stroke="#ab7666" />
        <circle cx="12" cy="12" r="7.7" fill="#463c40" />
        {!compact && <path d="M6.4 12a5.6 5.6 0 0 1 5.6-5.6m5.6 5.6a5.6 5.6 0 0 1-5.6 5.6" fill="none" stroke="#857071" strokeWidth=".85" />}
        <circle cx="12" cy="12" r="3.1" fill="#f7ccb3" />
        <circle cx="12" cy="12" r=".95" fill="#554249" />
      </>;
    case 'code':
      return <>
        <rect x="1.8" y="4.1" width="20.4" height="15.8" rx="2.6" fill="#38565f" stroke="#628590" />
        <path d="m6 8.5 3.8 3.5L6 15.5m6.5 0H17" fill="none" stroke="#d0f5e2" strokeWidth="2" />
      </>;
    case 'zip':
      return <>
        <path fill="#d4a367" stroke="#946c42" d="M3.6 8h16.8v10.8a1.8 1.8 0 0 1-1.8 1.8H5.4a1.8 1.8 0 0 1-1.8-1.8Z" />
        <rect x="2.2" y="4.1" width="19.6" height="5.5" rx="1.3" fill="#efd19e" stroke="#946c42" />
        <path d="M8.7 13.2h6.6" stroke="#78532f" strokeWidth="2.4" />
      </>;
    case 'doc': case 'pdf': case 'config': case 'file': {
      const [paper, edge, ink] = sheetColors[type];
      return <>
        <path d="M6 2.2h8.4L20 7.8v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4.2a2 2 0 0 1 2-2Z" fill={paper} stroke={edge} strokeWidth="1.15" />
        <path d="M14 2.4v4.2q0 1.6 1.6 1.6h4.2" stroke={edge} fill="none" />
        {type === 'doc' && <path d={compact ? 'M7.5 11.5h9m-9 4h6' : 'M7.5 10.5h5m-5 3.5h9m-9 3.5h7'} stroke={ink} strokeWidth="1.8" />}
        {type === 'config' && <g stroke={ink} strokeWidth="1.8"><path d="M7 11h10M7 16.5h10" /><path d="M10 9.3v3.4m4.3 2.1v3.4" strokeWidth="2.8" /></g>}
        {type === 'pdf' && <path d="M7 18c1.6 1.7 7.5-11.4 4.5-11.4-2.7 0 1.3 9.1 5.2 8.8 2.8-.2.1-4.4-6.6-.9C8 15.6 6.2 17.1 7 18Z" fill="none" stroke={ink} strokeWidth={compact ? 1.5 : 1.15} />}
      </>;
    }
  }
}

const sheetColors = {
  file: ['#f4f3ef', '#9a9b96', '#656862'],
  doc: ['#dfecf7', '#7e9cb7', '#426a92'],
  pdf: ['#fae3df', '#c78a84', '#a23e37'],
  config: ['#e1ebe6', '#8aa398', '#48695c'],
} as const;

export function FileIcon({ type, size = 16 }: FileIconProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" strokeLinejoin="round" strokeLinecap="round">
    {artwork(type, size <= 20)}
  </svg>;
}
