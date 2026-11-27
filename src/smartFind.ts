/**
 * Find a File: turns a description ("the course PDF I downloaded last
 * month", "screenshots from yesterday", "big videos") into a filter for
 * `smart_find` (src-tauri/src/smartfind.rs), and into the parts the dialog
 * shows as chips ("PDF", "Downloaded", "Last month", "course").
 *
 * All rules, no model: instant as you type, and nothing leaves the Mac.
 * What isn't a kind, a time, a place, a source, a size or an order is what
 * the file is about; the backend matches those words (and related ones) in
 * names, folders, web addresses and text.
 */

export type DateField = 'any' | 'added' | 'modified' | 'created' | 'opened' | 'downloaded';

export interface DateRange {
  field: DateField;
  /** Unix seconds; `to` exclusive. */
  from: number;
  to: number;
  /** How far outside the range still counts (seconds), less the further out. */
  fuzz: number;
}

export interface Source {
  needles: string[];
  agents: string[];
  dirs: string[];
}

/** What `smart_find` takes. */
export interface Filter {
  kinds: string[];
  exts: string[];
  date?: DateRange;
  downloaded: boolean;
  screenshot: boolean;
  opened: boolean;
  places: string[];
  folderWords: string[];
  sources: Source[];
  sizeMin?: number;
  sizeMax?: number;
  words: string[];
  sort?: 'newest' | 'oldest' | 'largest' | 'smallest';
}

export type PartType = 'kind' | 'time' | 'downloaded' | 'opened' | 'shot' | 'place' | 'source' | 'size' | 'sort' | 'word';

/** One thing understood, shown as a chip; `id` turns it off. */
export interface Part {
  id: string;
  type: PartType;
  label: string;
  /** The dates a time means ("Nov 16 – 22"). */
  detail?: string;
}

export interface Parsed {
  parts: Part[];
  filter: Filter;
  /** Something to search for (a filter or a word). */
  ready: boolean;
}

export interface ParseOptions {
  now?: Date;
  /** The folder the dialog was opened from, for "here" / "this folder". */
  here?: string;
  /** Parts the user turned off (their ids). */
  off?: ReadonlySet<string>;
}

// ── Vocabulary ──────────────────────────────────────────────

/** Kind words. Values: kind ids, or `.ext` for one extension. */
const KIND_WORDS: Record<string, string[]> = {
  image: ['image'], images: ['image'], img: ['image'], imgs: ['image'], picture: ['image'], pictures: ['image'],
  pic: ['image'], pics: ['image'], photo: ['image'], photos: ['image'], photograph: ['image'], photographs: ['image'],
  selfie: ['image'], selfies: ['image'], wallpaper: ['image'], wallpapers: ['image'],
  video: ['video'], videos: ['video'], vid: ['video'], vids: ['video'], movie: ['video'], movies: ['video'],
  clip: ['video'], clips: ['video'], film: ['video'], footage: ['video'],
  audio: ['audio'], song: ['audio'], songs: ['audio'], music: ['audio'], track: ['audio'], tracks: ['audio'],
  podcast: ['audio'], podcasts: ['audio'],
  recording: ['video', 'audio'], recordings: ['video', 'audio'],
  pdf: ['pdf'], pdfs: ['pdf'],
  doc: ['doc'], docs: ['doc'], docx: ['doc'], word: ['doc'],
  document: ['doc', 'pdf', 'text'], documents: ['doc', 'pdf', 'text'],
  spreadsheet: ['sheet'], spreadsheets: ['sheet'], sheet: ['sheet'], sheets: ['sheet'], excel: ['sheet'],
  xlsx: ['sheet'], xls: ['sheet'],
  presentation: ['slides'], presentations: ['slides'], slides: ['slides'], slideshow: ['slides'], deck: ['slides'],
  powerpoint: ['slides'], keynote: ['slides'], ppt: ['slides'], pptx: ['slides'],
  ebook: ['ebook'], ebooks: ['ebook'], epub: ['ebook'],
  app: ['app'], apps: ['app'], application: ['app'], applications: ['app'],
  installer: ['installer'], installers: ['installer'],
  folder: ['folder'], folders: ['folder'], directory: ['folder'], directories: ['folder'],
  archive: ['archive'], archives: ['archive'], compressed: ['archive'],
  font: ['font'], fonts: ['font'], typeface: ['font'],
  code: ['code'], script: ['code'], scripts: ['code'],
};

/** Two-word kinds, checked first. */
const KIND_PHRASES: Record<string, string[]> = {
  'screen recording': ['video'], 'screen recordings': ['video'],
  'voice memo': ['audio'], 'voice memos': ['audio'], 'voice note': ['audio'], 'voice notes': ['audio'],
  'voice recording': ['audio'], 'slide deck': ['slides'], 'word document': ['doc'], 'word file': ['doc'],
  'excel file': ['sheet'], 'excel sheet': ['sheet'], 'disk image': ['diskimage'], 'disk images': ['diskimage'],
  '3d model': ['model3d'], '3d models': ['model3d'], 'text file': ['text'], 'text files': ['text'],
  'source code': ['code'], 'zip file': ['.zip'], 'zip files': ['.zip'],
};

/** Labels for kind chips. */
const KIND_LABELS: Record<string, string> = {
  image: 'Images', video: 'Videos', audio: 'Audio', pdf: 'PDFs', doc: 'Word documents', sheet: 'Spreadsheets',
  slides: 'Presentations', text: 'Text files', code: 'Code', archive: 'Archives', app: 'Apps', folder: 'Folders',
  ebook: 'eBooks', font: 'Fonts', diskimage: 'Disk images', installer: 'Installers', design: 'Design files',
  model3d: '3D models',
};

/** Extensions taken as such even without "file" after them or a dot before. */
const BARE_EXTS = new Set([
  'png', 'jpg', 'jpeg', 'heic', 'gif', 'webp', 'svg', 'tiff', 'mp4', 'mov', 'mkv', 'avi', 'webm', 'mp3', 'wav',
  'm4a', 'flac', 'aac', 'csv', 'txt', 'json', 'zip', 'rar', '7z', 'dmg', 'iso', 'pkg', 'psd', 'blend', 'stl', 'fbx',
  'usdz', 'apk', 'exe', 'ttf', 'otf', 'ics', 'vcf', 'eml', 'xml', 'yaml', 'html', 'ipynb', 'sketch', 'fig', 'md',
]);
/** Extensions taken as such before "file" ("blend file", "key files"). */
const FILE_EXTS = new Set([
  ...BARE_EXTS, 'key', 'pages', 'numbers', 'obj', 'ai', 'eps', 'indd', 'xd', 'sql', 'py', 'js', 'ts', 'rs', 'java',
  'cpp', 'swift', 'kt', 'rb', 'go', 'php', 'sh', 'log', 'plist', 'db', 'sqlite', 'torrent', 'srt', 'vtt', 'mobi',
  'azw', 'cbz', 'cbr', 'mid', 'midi', 'aiff', 'ogg', 'opus', 'wma', 'wmv', 'flv', 'mpg', 'm4v', '3gp', 'raw', 'cr2',
  'nef', 'arw', 'dng', 'avif', 'bmp', 'ico', 'odt', 'ods', 'odp', 'rtf', 'tex', 'bib', 'ipa', 'deb', 'msi', 'jar',
  'gz', 'tar', 'tgz', 'heif', 'tif', 'gltf', 'glb', '3mf', 'step', 'afdesign', 'xcf', 'kra', 'procreate',
]);
const EXT_ALIASES: Record<string, string[]> = { jpg: ['jpg', 'jpeg'], jpeg: ['jpg', 'jpeg'], heic: ['heic', 'heif'], tiff: ['tif', 'tiff'] };

const SCREENSHOT = new Set(['screenshot', 'screenshots', 'screengrab', 'screengrabs', 'screencap', 'screencaps']);

type Unit = 'hour' | 'day' | 'week' | 'month' | 'year';
const UNITS: Record<string, Unit> = {
  hour: 'hour', hours: 'hour', hr: 'hour', hrs: 'hour',
  day: 'day', days: 'day',
  week: 'week', weeks: 'week', wk: 'week', wks: 'week',
  month: 'month', months: 'month', mo: 'month', mos: 'month',
  year: 'year', years: 'year', yr: 'year', yrs: 'year',
};
const NUMBERS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, couple: 2, few: 3, several: 4,
};
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY_SHORT: Record<string, number> = { sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6 };
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_SHORT: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
/** Month names that are also ordinary words: only after "in", "from", … or before a year. */
const AMBIGUOUS_MONTHS = new Set(['may', 'march', 'mar', 'jun', 'jul', 'aug']);
const TIME_PREPS = new Set(['in', 'from', 'during', 'on', 'last', 'this', 'since', 'before', 'after', 'until', 'of', 'past', 'around']);

/** Verbs that say which date: "downloaded last week", "edited on Monday". */
const VERBS: Record<string, DateField> = {
  downloaded: 'downloaded', download: 'downloaded', downloads: 'downloaded', downloading: 'downloaded', dl: 'downloaded', dled: 'downloaded',
  got: 'added', received: 'added', saved: 'added', added: 'added', stored: 'added', sent: 'added', moved: 'added', copied: 'added',
  made: 'created', created: 'created', wrote: 'created', written: 'created', exported: 'created', generated: 'created',
  designed: 'created', recorded: 'created', scanned: 'created', drew: 'created', drawn: 'created', started: 'created',
  took: 'created', taken: 'created', shot: 'created', snapped: 'created', captured: 'created',
  edited: 'modified', modified: 'modified', changed: 'modified', updated: 'modified', worked: 'modified',
  working: 'modified', revised: 'modified', fixed: 'modified',
  opened: 'opened', viewed: 'opened', used: 'opened', looked: 'opened', read: 'opened', watched: 'opened',
  listened: 'opened', played: 'opened', seen: 'opened', saw: 'opened', checked: 'opened',
};
const VERB_LABELS: Record<DateField, string> = {
  any: '', added: 'Added', modified: 'Edited', created: 'Created', opened: 'Opened', downloaded: 'Downloaded',
};
const DELETED = new Set(['deleted', 'trashed', 'removed', 'binned']);

/** Places: [path, label]. */
const PLACES: Record<string, [string, string]> = {
  downloads: ['~/Downloads', 'In Downloads'], desktop: ['~/Desktop', 'On the Desktop'],
  documents: ['~/Documents', 'In Documents'], pictures: ['~/Pictures', 'In Pictures'],
  movies: ['~/Movies', 'In Movies'], music: ['~/Music', 'In Music'], home: ['~', 'In the home folder'],
  icloud: ['~/Library/Mobile Documents/com~apple~CloudDocs', 'In iCloud Drive'],
  trash: ['~/.Trash', 'In the Trash'], bin: ['~/.Trash', 'In the Trash'],
  applications: ['/Applications', 'In Applications'],
};
/** Places that need "in"/"on"/"from" or "folder" (otherwise ordinary words). */
const PLACE_NEEDS_PREP = new Set(['desktop', 'documents', 'pictures', 'movies', 'music', 'home', 'applications', 'bin']);
const PLACE_PREPS = new Set(['in', 'on', 'from', 'inside', 'under', 'within', 'into', 'to']);

/** Where files come from. */
const SOURCES: Record<string, { label: string } & Source> = {
  youtube: { label: 'YouTube', needles: ['youtube.com', 'youtu.be', 'googlevideo', 'youtube'], agents: [], dirs: [] },
  yt: { label: 'YouTube', needles: ['youtube.com', 'youtu.be', 'googlevideo', 'youtube'], agents: [], dirs: [] },
  gmail: { label: 'Gmail', needles: ['mail.google.com', 'mail-attachment.googleusercontent.com'], agents: [], dirs: [] },
  // Other apps' own folders (Mail's downloads, WhatsApp's media) are off
  // limits: macOS asks before an app reads another's data. Files saved
  // from them carry the app's name instead.
  email: { label: 'Email', needles: ['mail.google.com', 'mail-attachment.googleusercontent.com', 'outlook', 'mail.yahoo'], agents: ['Mail'], dirs: [] },
  outlook: { label: 'Outlook', needles: ['outlook', 'office.com', 'office365'], agents: ['Microsoft Outlook'], dirs: [] },
  whatsapp: { label: 'WhatsApp', needles: ['whatsapp'], agents: ['WhatsApp'], dirs: [] },
  telegram: { label: 'Telegram', needles: ['telegram', 't.me'], agents: ['Telegram'], dirs: ['~/Downloads/Telegram Desktop'] },
  slack: { label: 'Slack', needles: ['slack.com', 'slack-files', 'slack-edge'], agents: ['Slack'], dirs: [] },
  discord: { label: 'Discord', needles: ['discord', 'discordapp'], agents: ['Discord'], dirs: [] },
  teams: { label: 'Teams', needles: ['teams.microsoft', 'sharepoint'], agents: ['Microsoft Teams'], dirs: [] },
  canvas: { label: 'Canvas', needles: ['instructure', 'canvas'], agents: [], dirs: [] },
  moodle: { label: 'Moodle', needles: ['moodle'], agents: [], dirs: [] },
  blackboard: { label: 'Blackboard', needles: ['blackboard', 'bbcollab'], agents: [], dirs: [] },
  coursera: { label: 'Coursera', needles: ['coursera'], agents: [], dirs: [] },
  udemy: { label: 'Udemy', needles: ['udemy'], agents: [], dirs: [] },
  github: { label: 'GitHub', needles: ['github.com', 'githubusercontent'], agents: [], dirs: [] },
  dropbox: { label: 'Dropbox', needles: ['dropbox'], agents: [], dirs: ['~/Dropbox', '~/Library/CloudStorage/Dropbox'] },
  onedrive: { label: 'OneDrive', needles: ['onedrive', 'sharepoint', '1drv'], agents: [], dirs: [] },
  drive: { label: 'Google Drive', needles: ['drive.google.com', 'drive.usercontent.google.com', 'docs.google.com'], agents: [], dirs: [] },
  gdrive: { label: 'Google Drive', needles: ['drive.google.com', 'drive.usercontent.google.com', 'docs.google.com'], agents: [], dirs: [] },
  airdrop: { label: 'AirDrop', needles: [], agents: ['sharingd', 'AirDrop'], dirs: [] },
  iphone: { label: 'iPhone', needles: ['iphone'], agents: [], dirs: [] },
  ipad: { label: 'iPad', needles: ['ipad'], agents: [], dirs: [] },
  reddit: { label: 'Reddit', needles: ['reddit', 'redd.it'], agents: [], dirs: [] },
  twitter: { label: 'X (Twitter)', needles: ['twitter', 'twimg', 'x.com'], agents: [], dirs: [] },
  instagram: { label: 'Instagram', needles: ['instagram', 'cdninstagram'], agents: [], dirs: [] },
};
const SOURCE_PHRASES: Record<string, string> = { 'google drive': 'drive', 'my phone': 'iphone', 'apple mail': 'email', 'microsoft teams': 'teams' };
/** "from the internet": downloaded, from anywhere. */
const ANYWHERE_ONLINE = new Set(['internet', 'web', 'online', 'browser', 'chrome', 'safari', 'firefox', 'arc', 'edge']);
const SOURCE_PREPS = new Set(['from', 'via', 'off', 'through', 'on', 'in']);

const STOP = new Set([
  'a', 'an', 'the', 'my', 'mine', 'our', 'your', 'his', 'her', 'their', 'i', "i'm", 'im', "i've", 'ive', 'me', 'we', 'you',
  'it', 'its', 'that', 'this', 'these', 'those', 'which', 'who', 'what', 'where', 'when', 'some', 'any', 'of', 'for',
  'to', 'in', 'on', 'at', 'by', 'with', 'about', 'from', 'into', 'and', 'or', 'but', 'is', 'was', 'were', 'are', 'be',
  'been', 'am', 'had', 'have', 'has', 'did', 'do', 'does', 'can', 'could', 'would', 'should', 'will', 'may', 'might',
  'must', 'find', 'show', 'search', 'look', 'looking', 'locate', 'want', 'need', 'please', 'file', 'files', 'item',
  'items', 'thing', 'things', 'stuff', 'one', 'ones', 'something', 'somewhere', 'think', 'guess', 'remember',
  'called', 'named', 'titled', 'there', 'just', 'like', 'kind', 'type', 'sort', 'around', 'maybe', 'probably',
  'also', 'again', 'sometime', 'someone', 'somebody', 'they', 'them', 'him', 'she', 'he', 'all', 'every', 'more',
  'less', 'than', 'then', 'so', 'very', 'really', 'same', 'other', 'another', 'new', 'old', 'get', 'ago', 'back',
  'up', 'out', 'over', 'under', 'during', 'since', 'before', 'after', 'here', 'there', 'own', 'how', 'version',
  'copy', 'last', 'first', 'time', 'times', 'ever', 'earlier', 'later', 'today', 'now', 'recently', 'lately',
  'gave', 'give', 'friend', 'not', 'no', 'yes', 'if', 'as', 'while', 'into', 'onto', 'off', 'via',
]);

// ── Dates ───────────────────────────────────────────────────

const DAY = 86_400;
const HOUR = 3_600;
const secs = (d: Date) => Math.floor(d.getTime() / 1000);
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes(), d.getSeconds());
const startOfMonth = (d: Date) => new Date(d.getFullYear(), d.getMonth(), 1);
const addMonths = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth() + n, 1);

/** The first day of the week where the user is (Monday unless the locale says otherwise). */
function weekStartDay(): number {
  try {
    const loc = new Intl.Locale(navigator.language) as Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } };
    const info = loc.getWeekInfo?.() ?? loc.weekInfo;
    if (info) return info.firstDay % 7; // 7 = Sunday
  } catch { /* old engine */ }
  return /^en-(US|CA)|^ja|^ko|^zh-TW|^pt-BR|^he|^ar/.test(navigator.language ?? '') ? 0 : 1;
}
function startOfWeek(d: Date): Date {
  const first = weekStartDay();
  const back = (d.getDay() - first + 7) % 7;
  return addDays(startOfDay(d), -back);
}

function fmtDay(d: Date, now: Date): string {
  return d.toLocaleDateString(undefined, d.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}
/** "Nov 16 – 22", "Oct 1 – 31", "Mar 3, 2025". */
export function fmtRange(from: number, to: number, now: Date): string {
  const a = new Date(from * 1000);
  const b = new Date(Math.max(from, Math.min(to, secs(now))) * 1000 - 1000);
  if (startOfDay(a).getTime() === startOfDay(b).getTime()) return fmtDay(a, now);
  const sameMonth = a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear();
  const sameYear = a.getFullYear() === now.getFullYear() && b.getFullYear() === now.getFullYear();
  if (sameMonth) return `${a.toLocaleDateString(undefined, { month: 'short' })} ${a.getDate()} – ${b.getDate()}${sameYear ? '' : `, ${a.getFullYear()}`}`;
  return `${fmtDay(a, now)} – ${fmtDay(b, now)}`;
}

interface Time { from: number; to: number; fuzz: number; label: string; sortNewest?: boolean }

function unitSpan(n: number, u: Unit, now: Date): Date {
  switch (u) {
    case 'hour': return new Date(now.getTime() - n * HOUR * 1000);
    case 'day': return addDays(now, -n);
    case 'week': return addDays(now, -7 * n);
    case 'month': return new Date(now.getFullYear(), now.getMonth() - n, now.getDate(), now.getHours(), now.getMinutes());
    case 'year': return new Date(now.getFullYear() - n, now.getMonth(), now.getDate(), now.getHours(), now.getMinutes());
  }
}
const UNIT_FUZZ: Record<Unit, number> = { hour: HOUR, day: 6 * HOUR, week: 2 * DAY, month: 4 * DAY, year: 10 * DAY };
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

function cap(s: string) { return s.charAt(0).toUpperCase() + s.slice(1); }

// ── The parser ──────────────────────────────────────────────

const TOKEN = /\.?[\p{L}\p{N}]+(?:['’][\p{L}]+)?(?:[-.][\p{L}\p{N}]+)*/gu;
export function tokenize(text: string): string[] {
  return (text.toLowerCase().replace(/’/g, "'").match(TOKEN) ?? []);
}

function num(tok: string | undefined): number | null {
  if (!tok) return null;
  if (/^\d+$/.test(tok)) return parseInt(tok, 10);
  return NUMBERS[tok] ?? null;
}
function monthOf(tok: string | undefined): number | null {
  if (!tok) return null;
  const i = MONTHS.indexOf(tok);
  if (i >= 0) return i;
  return MONTH_SHORT[tok.replace(/\.$/, '')] ?? null;
}
function weekdayOf(tok: string | undefined, strict: boolean): number | null {
  if (!tok) return null;
  const s = tok.endsWith('s') && WEEKDAYS.includes(tok.slice(0, -1)) ? tok.slice(0, -1) : tok;
  const i = WEEKDAYS.indexOf(s);
  if (i >= 0) return i;
  return strict ? null : WEEKDAY_SHORT[s] ?? null;
}
function yearOf(tok: string | undefined, now: Date): number | null {
  if (!tok || !/^(19|20)\d\d$/.test(tok)) return null;
  const y = parseInt(tok, 10);
  return y >= 1990 && y <= now.getFullYear() ? y : null;
}
function dayOf(tok: string | undefined): number | null {
  const m = tok?.match(/^(\d{1,2})(st|nd|rd|th)?$/);
  if (!m) return null;
  const d = parseInt(m[1], 10);
  return d >= 1 && d <= 31 ? d : null;
}

const MB = 1024 * 1024;
function sizeOf(tok: string | undefined, next: string | undefined): [number, number] | null {
  if (!tok) return null;
  const units: Record<string, number> = { b: 1, byte: 1, bytes: 1, k: 1024, kb: 1024, m: MB, mb: MB, meg: MB, megs: MB, g: 1024 * MB, gb: 1024 * MB, gig: 1024 * MB, gigs: 1024 * MB, tb: 1024 * 1024 * MB };
  const joined = tok.match(/^(\d+(?:\.\d+)?)(b|k|kb|m|mb|g|gb|tb)$/);
  if (joined) return [parseFloat(joined[1]) * units[joined[2]], 1];
  if (/^\d+(?:\.\d+)?$/.test(tok) && next && units[next]) return [parseFloat(tok) * units[next], 2];
  return null;
}
function fmtSize(n: number): string {
  if (n >= 1024 * MB) return `${+(n / 1024 / MB).toFixed(1)} GB`;
  if (n >= MB) return `${+(n / MB).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

/** Large and small, by kind: a large photo isn't a large video. "Big" also
 *  puts the largest first, so this only leaves out the plainly small. */
function bigFor(kinds: string[]): number {
  if (kinds.includes('video')) return 100 * MB;
  if (kinds.includes('app') || kinds.includes('diskimage') || kinds.includes('installer') || kinds.includes('archive')) return 200 * MB;
  if (kinds.includes('audio')) return 10 * MB;
  if (kinds.includes('image')) return 3 * MB;
  if (kinds.length && kinds.every(k => ['pdf', 'doc', 'sheet', 'slides', 'text', 'ebook'].includes(k))) return 5 * MB;
  return 50 * MB;
}
function smallFor(kinds: string[]): number {
  if (kinds.includes('video')) return 20 * MB;
  if (kinds.includes('image')) return 300 * 1024;
  return MB;
}

export function parseQuery(text: string, opts: ParseOptions = {}): Parsed {
  const now = opts.now ?? new Date();
  const off = opts.off ?? new Set<string>();
  const t = tokenize(text);
  const today = startOfDay(now);

  const kinds: string[] = [];
  const exts: string[] = [];
  let time: Time | null = null;
  let field: DateField = 'any';
  let downloaded = false;
  let opened = false;
  let screenshot = false;
  const places: [string, string][] = [];
  const folderWords: string[] = [];
  const sources: { key: string; label: string; src: Source }[] = [];
  let online = false;
  let size: { min?: number; max?: number; label: string } | null = null;
  let bigness: 'big' | 'small' | null = null;
  let sort: Filter['sort'];
  const words: string[] = [];
  let deleted = false;

  const setTime = (tm: Time) => { if (!time) time = tm; };

  /** A time expression starting at `i`: [tokens used, time] or null. */
  const timeAt = (i: number): [number, Time] | null => {
    const a = t[i], b = t[i + 1], c = t[i + 2], d = t[i + 3];
    // today, this morning, tonight, earlier today
    if (a === 'today' || (a === 'earlier' && b === 'today')) {
      return [a === 'today' ? 1 : 2, { from: secs(today), to: secs(now) + 60, fuzz: 2 * HOUR, label: 'Today' }];
    }
    if (a === 'this' && (b === 'morning' || b === 'afternoon' || b === 'evening')) {
      const [h0, h1] = b === 'morning' ? [0, 12] : b === 'afternoon' ? [12, 18] : [17, 24];
      return [2, { from: secs(today) + h0 * HOUR, to: secs(today) + h1 * HOUR, fuzz: 2 * HOUR, label: `This ${b}` }];
    }
    if (a === 'tonight') return [1, { from: secs(today) + 17 * HOUR, to: secs(now) + 60, fuzz: 2 * HOUR, label: 'Tonight' }];
    if (a === 'yesterday') {
      return [1, { from: secs(today) - DAY, to: secs(today), fuzz: 3 * HOUR, label: 'Yesterday' }];
    }
    if (a === 'last' && b === 'night') {
      return [2, { from: secs(today) - 6 * HOUR, to: secs(today) + 4 * HOUR, fuzz: 2 * HOUR, label: 'Last night' }];
    }
    if (a === 'day' && b === 'before' && c === 'yesterday') {
      return [3, { from: secs(today) - 2 * DAY, to: secs(today) - DAY, fuzz: 3 * HOUR, label: 'The day before yesterday' }];
    }
    // this week / last month / past year / this weekend
    if ((a === 'this' || a === 'last' || a === 'past' || a === 'previous') && b && (UNITS[b] || b === 'weekend')) {
      const u = UNITS[b];
      if (b === 'weekend') {
        const back = (now.getDay() + 1) % 7; // days since Saturday
        let sat = addDays(today, -back);
        if (a !== 'this' && back <= 1) sat = addDays(sat, -7);
        return [2, { from: secs(sat), to: secs(addDays(sat, 2)), fuzz: 6 * HOUR, label: a === 'this' ? 'This weekend' : 'Last weekend' }];
      }
      if (a === 'past') {
        return [2, { from: secs(unitSpan(1, u, now)), to: secs(now) + 60, fuzz: UNIT_FUZZ[u] / 2, label: `The past ${b}` }];
      }
      if (u === 'week') {
        const sow = startOfWeek(now);
        return a === 'this'
          ? [2, { from: secs(sow), to: secs(now) + 60, fuzz: DAY, label: 'This week' }]
          : [2, { from: secs(addDays(sow, -7)), to: secs(sow), fuzz: 2 * DAY, label: 'Last week' }];
      }
      if (u === 'month') {
        const som = startOfMonth(now);
        return a === 'this'
          ? [2, { from: secs(som), to: secs(now) + 60, fuzz: 2 * DAY, label: 'This month' }]
          : [2, { from: secs(addMonths(som, -1)), to: secs(som), fuzz: 4 * DAY, label: 'Last month' }];
      }
      if (u === 'year') {
        const soy = new Date(now.getFullYear(), 0, 1);
        return a === 'this'
          ? [2, { from: secs(soy), to: secs(now) + 60, fuzz: 10 * DAY, label: 'This year' }]
          : [2, { from: secs(new Date(now.getFullYear() - 1, 0, 1)), to: secs(soy), fuzz: 10 * DAY, label: 'Last year' }];
      }
      if (u === 'day') return [2, { from: secs(addDays(now, -1)), to: secs(now) + 60, fuzz: 6 * HOUR, label: 'The past day' }];
      if (u === 'hour') return [2, { from: secs(now) - HOUR, to: secs(now) + 60, fuzz: 30 * 60, label: 'The past hour' }];
    }
    // (in|within|over) (the) (last|past|previous) N units
    {
      let j = i;
      if (t[j] === 'in' || t[j] === 'within' || t[j] === 'over' || t[j] === 'during') j++;
      if (t[j] === 'the') j++;
      const hasLast = t[j] === 'last' || t[j] === 'past' || t[j] === 'previous';
      if (hasLast || j > i) {
        if (hasLast) j++;
        const n = num(t[j]);
        const u = UNITS[t[j + 1] ?? ''];
        if (n != null && u && (hasLast || t[i] === 'within')) {
          return [j + 2 - i, { from: secs(unitSpan(n, u, now)), to: secs(now) + 60, fuzz: UNIT_FUZZ[u] / 2, label: `The past ${plural(n, u)}` }];
        }
        // "in the last few days", "the past couple of weeks"
        if (hasLast && (t[j] === 'few' || t[j] === 'couple' || t[j] === 'several')) {
          const k = t[j + 1] === 'of' ? j + 2 : j + 1;
          const uu = UNITS[t[k] ?? ''];
          if (uu) {
            const nn = NUMBERS[t[j]] + (t[j] === 'few' ? 1 : 0);
            return [k + 1 - i, { from: secs(unitSpan(nn, uu, now)), to: secs(now) + 60, fuzz: UNIT_FUZZ[uu], label: `The past few ${uu}s` }];
          }
        }
      }
    }
    // N units ago / a few days ago / a couple of weeks ago
    {
      let j = i;
      if (t[j] === 'a' && (t[j + 1] === 'few' || t[j + 1] === 'couple')) j++;
      const vague = t[j] === 'few' || t[j] === 'couple' || t[j] === 'several';
      const n = num(t[j]);
      const k = t[j + 1] === 'of' ? j + 2 : j + 1;
      const u = UNITS[t[k] ?? ''];
      if (n != null && u && t[k + 1] === 'ago') {
        const used = k + 2 - i;
        if (vague) {
          const lo = n === 2 ? 1 : 2, hi = n === 2 ? 3 : 6;
          return [used, { from: secs(unitSpan(hi, u, startOfDay(now))), to: secs(unitSpan(lo, u, now)), fuzz: UNIT_FUZZ[u], label: `A ${t[j]} ${u}s ago` }];
        }
        if (u === 'day' || u === 'hour') {
          const at = u === 'day' ? addDays(today, -n) : new Date(now.getTime() - n * HOUR * 1000);
          const span = u === 'day' ? DAY : 2 * HOUR;
          const from = u === 'day' ? secs(at) : secs(at) - HOUR;
          return [used, { from, to: from + span, fuzz: u === 'day' ? DAY : HOUR, label: `${cap(plural(n, u))} ago` }];
        }
        // Weeks, months, years ago: around then, not a calendar unit.
        const centre = unitSpan(n, u, now);
        const half = u === 'week' ? 3 * DAY : u === 'month' ? 12 * DAY : 120 * DAY;
        return [used, { from: secs(centre) - half, to: secs(centre) + half, fuzz: UNIT_FUZZ[u] * 2, label: n === 1 ? `A ${u} ago` : `${cap(plural(n, u))} ago` }];
      }
    }
    // recently / recent / lately
    if (a === 'recently' || a === 'recent' || a === 'lately' || (a === 'just' && b === 'now')) {
      return [a === 'just' ? 2 : 1, { from: secs(addDays(now, -30)), to: secs(now) + 60, fuzz: 0, label: 'Recently', sortNewest: true }];
    }
    // older than N units / more than N units ago
    if ((a === 'older' || a === 'more') && b === 'than') {
      const n = num(c), u = UNITS[d ?? ''];
      if (n != null && u) {
        const used = t[i + 4] === 'ago' ? 5 : 4;
        return [used, { from: 0, to: secs(unitSpan(n, u, now)), fuzz: 0, label: `Older than ${plural(n, u)}` }];
      }
    }
    // on Monday / last Tuesday / friday
    {
      let j = i;
      const lead = t[j] === 'on' || t[j] === 'last' || t[j] === 'this' || t[j] === 'past' ? t[j++] : null;
      const wd = weekdayOf(t[j], !lead);
      if (wd != null) {
        let back = (now.getDay() - wd + 7) % 7;
        if (lead === 'last' && back === 0) back = 7;
        const day = addDays(today, -back);
        const name = WEEKDAYS[wd];
        const label = back === 0 ? 'Today' : back === 1 ? 'Yesterday' : `${lead === 'last' ? 'Last ' : 'On '}${cap(name)}`;
        return [j + 1 - i, { from: secs(day), to: secs(day) + DAY, fuzz: 6 * HOUR, label }];
      }
    }
    // in March / last March / March 2025 / Nov 18 / 18 November / in 2024
    {
      let j = i;
      const lead = TIME_PREPS.has(t[j]) ? t[j++] : null;
      if (t[j] === 'the') j++;
      // "18 nov", "18th of november"
      const dd = dayOf(t[j]);
      if (dd != null) {
        const k = t[j + 1] === 'of' ? j + 2 : j + 1;
        const m = monthOf(t[k]);
        if (m != null) {
          const y = yearOf(t[k + 1], now);
          let date = new Date(y ?? now.getFullYear(), m, dd);
          if (y == null && date > now) date = new Date(now.getFullYear() - 1, m, dd);
          return [k + (y != null ? 2 : 1) - i, { from: secs(date), to: secs(date) + DAY, fuzz: DAY, label: fmtDay(date, now) }];
        }
      }
      const m = monthOf(t[j]);
      if (m != null) {
        const y = yearOf(t[j + 1], now) ?? (t[j + 1] === 'of' ? yearOf(t[j + 2], now) : null);
        const day = y == null ? dayOf(t[j + 1]) : null;
        const ambiguous = AMBIGUOUS_MONTHS.has(t[j]);
        if (!ambiguous || lead || y != null || day != null) {
          if (day != null) {
            let date = new Date(now.getFullYear(), m, day);
            if (date > now) date = new Date(now.getFullYear() - 1, m, day);
            return [j + 2 - i, { from: secs(date), to: secs(date) + DAY, fuzz: DAY, label: fmtDay(date, now) }];
          }
          let year = y ?? now.getFullYear();
          if (y == null && (m > now.getMonth() || (lead === 'last' && m === now.getMonth()))) year--;
          const start = new Date(year, m, 1);
          const used = j + 1 + (y != null ? (t[j + 1] === 'of' ? 2 : 1) : 0) - i;
          const label = `${lead === 'since' ? 'Since ' : lead === 'before' ? 'Before ' : 'In '}${start.toLocaleDateString(undefined, year === now.getFullYear() ? { month: 'long' } : { month: 'long', year: 'numeric' })}`;
          return [used, { from: secs(start), to: secs(addMonths(start, 1)), fuzz: 3 * DAY, label }];
        }
      }
      const y = lead && lead !== 'last' && lead !== 'this' ? yearOf(t[j], now) : null;
      if (y != null) {
        return [j + 1 - i, { from: secs(new Date(y, 0, 1)), to: secs(new Date(y + 1, 0, 1)), fuzz: 10 * DAY, label: `${lead === 'since' ? 'Since' : lead === 'before' ? 'Before' : 'In'} ${y}` }];
      }
    }
    return null;
  };

  let i = 0;
  while (i < t.length) {
    const a = t[i], b = t[i + 1];
    const two = b ? `${a} ${b}` : '';

    // ── Time (with "since"/"before" bending it) ──
    const tm = timeAt(i);
    if (tm) {
      const [n, v] = tm;
      const lead = t[i];
      if (lead === 'since' || lead === 'after') v.to = secs(now) + 60;
      if (lead === 'before' || lead === 'until') { v.to = v.from; v.from = 0; }
      setTime(v);
      if (v.sortNewest && !sort) sort = 'newest';
      i += n;
      continue;
    }

    // ── Size ──
    {
      const cmp = ({ over: 'min', above: 'min', bigger: 'min', larger: 'min', greater: 'min', more: 'min', exceeding: 'min', under: 'max', below: 'max', smaller: 'max', less: 'max', within: 'max' } as const)[a as 'over'];
      if (cmp) {
        const j = t[i + 1] === 'than' ? i + 2 : i + 1;
        const s = sizeOf(t[j], t[j + 1]);
        if (s) {
          size = cmp === 'min' ? { min: s[0], label: `Over ${fmtSize(s[0])}` } : { max: s[0], label: `Under ${fmtSize(s[0])}` };
          i = j + s[1];
          continue;
        }
      }
      if ((a === 'at' && (b === 'least' || b === 'most'))) {
        const s = sizeOf(t[i + 2], t[i + 3]);
        if (s) {
          size = b === 'least' ? { min: s[0], label: `Over ${fmtSize(s[0])}` } : { max: s[0], label: `Under ${fmtSize(s[0])}` };
          i += 2 + s[1];
          continue;
        }
      }
      const s = sizeOf(a, b);
      if (s && (s[1] === 2 || /[a-z]$/.test(a))) {
        size = { min: s[0] * 0.7, max: s[0] * 1.4, label: `About ${fmtSize(s[0])}` };
        i += s[1];
        continue;
      }
      if (['big', 'large', 'huge', 'heavy', 'massive', 'bigger', 'larger', 'giant', 'enormous'].includes(a)) { bigness = 'big'; i++; continue; }
      if (['small', 'tiny', 'little', 'smaller', 'lightweight'].includes(a)) { bigness = 'small'; i++; continue; }
      if (a === 'biggest' || a === 'largest') { sort = 'largest'; i++; continue; }
      if (a === 'smallest') { sort = 'smallest'; i++; continue; }
    }

    // ── Order ──
    if (a === 'latest' || a === 'newest' || (a === 'most' && b === 'recent') || (a === 'last' && b !== 'night')) {
      // "last" here isn't a time ("the last PDF I downloaded").
      sort = 'newest';
      i += a === 'most' ? 2 : 1;
      continue;
    }
    if (a === 'oldest' || a === 'earliest') { sort = 'oldest'; i++; continue; }

    // ── Places ──
    {
      let j = i;
      const prep = PLACE_PREPS.has(t[j]) ? t[j++] : null;
      if (t[j] === 'my' || t[j] === 'the') j++;
      const w = t[j];
      const hereWord = w === 'here' || ((w === 'this' || w === 'current') && (t[j + 1] === 'folder' || t[j + 1] === 'directory'));
      if (hereWord && opts.here) {
        places.push([opts.here, 'In this folder']);
        i = j + (w === 'here' ? 1 : 2);
        continue;
      }
      if (w === 'icloud') {
        places.push(PLACES.icloud);
        i = j + (t[j + 1] === 'drive' ? 2 : 1);
        continue;
      }
      if (w === 'recycle' && t[j + 1] === 'bin') { places.push(PLACES.trash); deleted = true; i = j + 2; continue; }
      const place = w ? PLACES[w] ?? (w === 'download' && (t[j + 1] === 'folder' || prep) ? PLACES.downloads : undefined) : undefined;
      const folderAfter = t[j + 1] === 'folder' || t[j + 1] === 'directory';
      if (place && (prep || folderAfter || !PLACE_NEEDS_PREP.has(w)) && !(w === 'downloads' && !prep && !folderAfter && t[j - 1] !== 'my')) {
        places.push(place);
        if (w === 'trash' || w === 'bin') deleted = true;
        i = j + 1 + (folderAfter ? 1 : 0);
        continue;
      }
      // "in the physics folder"
      if (prep && w && folderAfter && !STOP.has(w)) {
        folderWords.push(w);
        i = j + 2;
        continue;
      }
      if (prep === 'in' && t[i + 1] === 'a' && t[i + 2] && (t[i + 3] === 'folder')) {
        folderWords.push(t[i + 2]);
        i += 4;
        continue;
      }
    }

    // ── Sources ──
    {
      let j = i;
      const prep = SOURCE_PREPS.has(t[j]) ? t[j++] : null;
      if (t[j] === 'my' || t[j] === 'the' || t[j] === 'a') j++;
      const w = t[j], w2 = t[j + 1] ? `${w} ${t[j + 1]}` : '';
      const key = SOURCE_PHRASES[w2] ?? (SOURCES[w] ? w : null);
      const n = SOURCE_PHRASES[w2] ? 2 : 1;
      // Bare names of sites count ("youtube video"); "drive" and "email" need "from".
      if (key && (prep === 'from' || prep === 'via' || prep === 'off' || prep === 'through' || (prep === 'on' && key !== 'iphone') || (!prep && !['drive', 'email', 'teams', 'iphone', 'ipad', 'canvas'].includes(key)))) {
        const s = SOURCES[key];
        if (!sources.some(x => x.label === s.label)) sources.push({ key, label: s.label, src: { needles: s.needles, agents: s.agents, dirs: s.dirs } });
        i = j + n;
        continue;
      }
      if (prep === 'from' && w && ANYWHERE_ONLINE.has(w)) { online = true; i = j + 1; continue; }
      if (prep === 'from' && w === 'the' && ANYWHERE_ONLINE.has(t[j + 1])) { online = true; i = j + 2; continue; }
    }

    // ── Screenshots ──
    if (SCREENSHOT.has(a) || (a === 'screen' && (b === 'shot' || b === 'shots' || b === 'capture' || b === 'captures' || b === 'grab'))) {
      screenshot = true;
      if (!kinds.includes('image')) kinds.push('image');
      i += SCREENSHOT.has(a) ? 1 : 2;
      continue;
    }

    // ── Kinds ──
    if (KIND_PHRASES[two]) {
      for (const k of KIND_PHRASES[two]) {
        if (k.startsWith('.')) { if (!exts.includes(k.slice(1))) exts.push(k.slice(1)); } else if (!kinds.includes(k)) kinds.push(k);
      }
      if (two.startsWith('screen recording')) screenshot = true;
      i += 2;
      continue;
    }
    // ".psd", "psd file(s)", "png"
    {
      const dotted = a.startsWith('.') ? a.slice(1) : null;
      const fileAfter = b === 'file' || b === 'files';
      const bare = !dotted && BARE_EXTS.has(a);
      const ext = dotted ?? (fileAfter && FILE_EXTS.has(a) ? a : bare ? a : null);
      if (ext && !KIND_WORDS[ext]) {
        for (const e of EXT_ALIASES[ext] ?? [ext]) if (!exts.includes(e)) exts.push(e);
        i += dotted || !fileAfter ? 1 : 2;
        continue;
      }
    }
    if (KIND_WORDS[a] && !(a === 'word' && b !== 'doc' && b !== 'docs' && b !== 'file' && b !== 'files' && b !== 'document' && b !== 'documents')) {
      // "word" alone is just a word; "word doc" is a kind.
      const ks = KIND_WORDS[a];
      // "code"/"script" only when nothing else says the kind.
      if (!(ks[0] === 'code' && t.some(x => x !== a && KIND_WORDS[x] && KIND_WORDS[x][0] !== 'code'))) {
        for (const k of ks) if (!kinds.includes(k)) kinds.push(k);
        // "document" as a kind, unless "documents folder" (handled above).
        i += a === 'word' ? 2 : 1;
        if (a === 'wallpaper' || a === 'wallpapers' || a === 'selfie' || a === 'selfies' || a === 'podcast' || a === 'podcasts') words.push(a.replace(/s$/, ''));
        continue;
      }
    }

    // ── Verbs ──
    if (VERBS[a]) {
      const f = VERBS[a];
      if (f === 'downloaded') downloaded = true;
      if (f === 'opened') opened = true;
      if (field === 'any' || f === 'downloaded') field = f;
      i++;
      continue;
    }
    if (DELETED.has(a)) {
      deleted = true;
      if (!places.some(p => p[0] === PLACES.trash[0])) places.push(PLACES.trash);
      i++;
      continue;
    }

    // ── What it's about ──
    if (!STOP.has(a) && (a.length > 1 || /\d/.test(a))) words.push(a.replace(/^\./, ''));
    i++;
  }

  // ── Into a filter and chips ──
  const parts: Part[] = [];
  const filter: Filter = { kinds: [], exts: [], downloaded: false, screenshot: false, opened: false, places: [], folderWords: [], sources: [], words: [] };
  const on = (id: string) => !off.has(id);

  for (const k of kinds) {
    const id = `kind:${k}`;
    // Screenshots stand in for "Images".
    if (k === 'image' && screenshot) continue;
    parts.push({ id, type: 'kind', label: KIND_LABELS[k] ?? k });
    if (on(id)) filter.kinds.push(k);
  }
  if (screenshot) {
    const isVideo = kinds.includes('video');
    parts.push({ id: 'shot', type: 'shot', label: isVideo ? 'Screen recordings' : 'Screenshots' });
    if (on('shot')) {
      filter.screenshot = true;
      if (!isVideo && !filter.kinds.includes('image')) filter.kinds.push('image');
    }
  }
  if (exts.length) {
    const id = `ext:${exts.join(',')}`;
    parts.push({ id, type: 'kind', label: exts.map(e => `.${e}`).join(' ') });
    if (on(id)) filter.exts.push(...exts);
  }
  if (downloaded || online) {
    parts.push({ id: 'downloaded', type: 'downloaded', label: online && !downloaded ? 'From the internet' : 'Downloaded' });
    if (on('downloaded')) filter.downloaded = true;
  }
  for (const s of sources) {
    const id = `source:${s.key}`;
    parts.push({ id, type: 'source', label: `From ${s.label}` });
    if (on(id)) filter.sources.push(s.src);
  }
  const effField: DateField = field === 'downloaded' && !filter.downloaded ? 'any' : field;
  if (time) {
    const tm: Time = time;
    const verb = effField !== 'any' && effField !== 'downloaded' ? VERB_LABELS[effField] : '';
    const label = verb ? `${verb} ${tm.label.charAt(0).toLowerCase()}${tm.label.slice(1)}` : tm.label;
    const range = tm.from > 0 && !/^(today|yesterday|tonight)$/i.test(tm.label) ? fmtRange(tm.from, tm.to, now) : '';
    const detail = range && range !== tm.label ? range : undefined;
    parts.push({ id: 'time', type: 'time', label, detail });
    if (on('time')) filter.date = { field: deleted ? 'added' : effField, from: tm.from, to: tm.to, fuzz: tm.fuzz };
  } else if (opened && !downloaded) {
    parts.push({ id: 'opened', type: 'opened', label: 'Opened before' });
    if (on('opened')) { filter.opened = true; if (!sort) filter.sort = 'newest'; }
  }
  for (const [path, label] of places) {
    const id = `place:${path}`;
    if (parts.some(p => p.id === id)) continue;
    parts.push({ id, type: 'place', label });
    if (on(id)) filter.places.push(path);
  }
  for (const w of folderWords) {
    const id = `folder:${w}`;
    parts.push({ id, type: 'place', label: `In “${w}” folders` });
    if (on(id)) filter.folderWords.push(w);
  }
  if (size) {
    parts.push({ id: 'size', type: 'size', label: size.label });
    if (on('size')) { filter.sizeMin = size.min; filter.sizeMax = size.max; }
  } else if (bigness) {
    const n = bigness === 'big' ? bigFor(filter.kinds) : smallFor(filter.kinds);
    parts.push({ id: 'size', type: 'size', label: bigness === 'big' ? `Large (over ${fmtSize(n)})` : `Small (under ${fmtSize(n)})` });
    if (on('size')) {
      if (bigness === 'big') { filter.sizeMin = n; if (!sort) sort = 'largest'; } else filter.sizeMax = n;
    }
  }
  if (sort) {
    const label = { newest: 'Newest first', oldest: 'Oldest first', largest: 'Largest first', smallest: 'Smallest first' }[sort];
    parts.push({ id: 'sort', type: 'sort', label });
    if (on('sort')) filter.sort = sort;
  }
  const seen = new Set<string>();
  for (const w of words) {
    if (seen.has(w)) continue;
    seen.add(w);
    const id = `word:${w}`;
    parts.push({ id, type: 'word', label: w });
    if (on(id)) filter.words.push(w);
  }

  const ready = !!(filter.kinds.length || filter.exts.length || filter.date || filter.downloaded || filter.screenshot
    || filter.opened || filter.places.length || filter.folderWords.length || filter.sources.length
    || filter.sizeMin != null || filter.sizeMax != null || filter.words.length);
  return { parts, filter, ready };
}

/** Whether a toolbar search reads like a description worth searching the Mac for. */
export function looksLikeDescription(text: string): boolean {
  const p = parseQuery(text);
  return p.parts.some(x => x.type !== 'word') || p.parts.filter(x => x.type === 'word').length >= 3;
}
