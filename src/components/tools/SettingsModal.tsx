import { FolderDefault } from './FolderDefault';
import { useEffect, useId, useState } from 'react';
import { profileBin, useAppStore } from '../../store';
import { changeSettings, reloadSettingsIntoStore } from '../../settingsSync';
import { EDITOR_FONT_MAX, EDITOR_FONT_MIN, reloadPrefs, setPrefs, UI_SCALES, usePrefs, type Accent, type Appearance, type Corners, type DateFormat, type NewWindowFolder, type SizeUnits, type Spacing } from '../../prefs';
import { formatDate, formatSize } from '../../utils';
import type { AgentProfile, GroupBy, QuickLocation, SettingsTab, SortCol, SortDir } from '../../types';
import { Modal, shortDir } from './Modal';
import { AiProviderBar, useAiProvider } from './AiShared';
import { TAG_MEMORY } from './AiTools';
import { SIG_KEY } from './PdfTools';
import { PREFS as PRINT_PREFS } from './PrintModal';
import { SHORTCUTS } from './shortcuts';
import '../../styles/settings.css';

/**
 * Settings (⌘,): what has no control of its own in a file window. Hidden
 * files, the view, grouping and column widths are changed where they're
 * shown (toolbar, View menu, right-click); this is for the rest: how the
 * app looks (including its size, spacing and corners), where new windows open, how names, sizes and dates read, the
 * sidebar's places, the text editor, terminals and AI, and what the app
 * remembers. A change applies to every open window at once (settingsSync.ts
 * for the store, prefs.ts for the rest).
 */

const TABS: [SettingsTab, string, string][] = [
  ['general', 'General', 'M19.4 13a7.5 7.5 0 000-2l2.1-1.6-2-3.5-2.5 1a7.6 7.6 0 00-1.7-1l-.4-2.6h-4l-.4 2.6a7.6 7.6 0 00-1.7 1l-2.5-1-2 3.5L4.6 11a7.5 7.5 0 000 2l-2.1 1.6 2 3.5 2.5-1c.5.4 1.1.7 1.7 1l.4 2.6h4l.4-2.6c.6-.3 1.2-.6 1.7-1l2.5 1 2-3.5-2.1-1.6zM12 15.5a3.5 3.5 0 110-7 3.5 3.5 0 010 7z'],
  ['appearance', 'Appearance', 'M12 2a10 10 0 100 20 10 10 0 000-20zm0 18V4a8 8 0 010 16z'],
  ['sidebar', 'Sidebar', 'M3 5a2 2 0 012-2h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V5zm2 0v14h4V5H5zm6 0v14h8V5h-8z'],
  ['editor', 'Editor', 'M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z'],
  ['terminal', 'Terminal & AI', 'M20 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V6a2 2 0 00-2-2zm0 14H4V8h16v10zm-2-1h-6v-2h6v2zM7.5 17l-1.41-1.41L8.67 13l-2.59-2.59L7.5 9l4 4-4 4z'],
  ['privacy', 'Privacy', 'M18 8h-1V6a5 5 0 00-10 0v2H6a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2V10a2 2 0 00-2-2zm-6 9a2 2 0 110-4 2 2 0 010 4zm3.1-9H8.9V6a3.1 3.1 0 016.2 0v2z'],
  ['shortcuts', 'Shortcuts', 'M20 5H4a2 2 0 00-2 2v10a2 2 0 002 2h16a2 2 0 002-2V7a2 2 0 00-2-2zm-9 3h2v2h-2V8zm0 3h2v2h-2v-2zM8 8h2v2H8V8zm0 3h2v2H8v-2zm-1 2H5v-2h2v2zm0-3H5V8h2v2zm9 7H8v-2h8v2zm0-4h-2v-2h2v2zm0-3h-2V8h2v2zm3 3h-2v-2h2v2zm0-3h-2V8h2v2z'],
];

const SORT_COLS: [SortCol, string][] = [
  ['name', 'Name'], ['kind', 'Kind'], ['added', 'Date Added'], ['modified', 'Date Modified'],
  ['created', 'Date Created'], ['opened', 'Date Last Opened'], ['size', 'Size'],
];

const GROUPS: [GroupBy, string][] = [
  ['none', 'Don’t group'], ['kind', 'Kind'], ['date', 'Date'], ['size', 'Size'], ['name', 'Name'],
];

/** macOS's own accent colours, light and dark (the swatch shows the light one). */
const ACCENTS: [Accent, string, string][] = [
  ['system', 'Multicolor', ''],
  ['blue', 'Blue', '#007AFF'],
  ['purple', 'Purple', '#953D96'],
  ['pink', 'Pink', '#F74F9E'],
  ['red', 'Red', '#E0383E'],
  ['orange', 'Orange', '#F7821B'],
  ['yellow', 'Yellow', '#FCB827'],
  ['green', 'Green', '#62BA46'],
  ['graphite', 'Graphite', '#989898'],
];

// ── Remembered tool choices (localStorage) ────────────────────

function readLS(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeLS(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { /* storage off: nothing to change */ }
}
function readJSON<T>(key: string, fallback: T): T {
  try { return (JSON.parse(readLS(key) ?? 'null') as T) ?? fallback; } catch { return fallback; }
}
// ── Building blocks ───────────────────────────────────────────

function Group({ title, hint, children }: { title: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="set-group" aria-label={title}>
      <h3 className="set-group-title">{title}</h3>
      <div className="set-card">{children}</div>
      {hint && <p className="set-group-hint">{hint}</p>}
    </section>
  );
}

/** One line of a group: what it is on the left, its control on the right. */
function Row({ label, hint, children }: {
  label: string;
  hint?: React.ReactNode;
  children: (id: string) => React.ReactNode;
}) {
  const id = useId();
  return (
    <div className="set-row">
      <div className="set-row-text">
        <label className="set-label" htmlFor={id}>{label}</label>
        {hint && <div className="set-row-hint">{hint}</div>}
      </div>
      <div className="set-control">{children(id)}</div>
    </div>
  );
}

function Switch({ id, checked, onChange }: { id: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <input
      id={id}
      type="checkbox"
      role="switch"
      className="set-switch"
      checked={checked}
      onChange={e => onChange(e.target.checked)}
    />
  );
}

function Segmented<T extends string>({ id, value, options, onChange, label }: {
  id?: string;
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div id={id} className="set-seg" role="radiogroup" aria-label={label}>
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          className={`set-seg-btn${value === v ? ' on' : ''}`}
          onClick={() => onChange(v)}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

function Select<T extends string | number>({ id, value, options, onChange }: {
  id: string;
  value: T;
  options: [T, string][];
  onChange: (v: T) => void;
}) {
  return (
    <select
      id={id}
      className="modal-input set-select"
      value={String(value)}
      onChange={e => {
        const hit = options.find(([v]) => String(v) === e.target.value);
        if (hit) onChange(hit[0]);
      }}
    >
      {options.map(([v, text]) => <option key={String(v)} value={String(v)}>{text}</option>)}
    </select>
  );
}

const Glyph = ({ d, size = 14 }: { d: string; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={d} /></svg>
);

// ── Panes ─────────────────────────────────────────────────────

const STANDARD_FOLDERS: [NewWindowFolder, string][] = [
  ['current', 'The folder of the window in front'],
  ['home', 'Home'],
  ['desktop', 'Desktop'],
  ['documents', 'Documents'],
  ['downloads', 'Downloads'],
];

function GeneralPane() {
  const { defaultSortCol, defaultSortDir, defaultGroupBy, folderSorts, folderGroups, customLocations } = useAppStore();
  const { newWindowFolder, newWindowPath, confirmTrash } = usePrefs();
  const remembered = new Set([...Object.keys(folderSorts), ...Object.keys(folderGroups)]).size;
  const setSort = (col: SortCol, dir: SortDir) => changeSettings({ defaultSort: { col, dir } });

  // A pinned folder can be where new windows open too; one picked before
  // and since unpinned stays listed while it's the choice.
  const folders = customLocations.map(l => l.path);
  if (newWindowFolder === 'path' && newWindowPath && !folders.includes(newWindowPath)) folders.push(newWindowPath);
  const where = newWindowFolder === 'path' ? `path:${newWindowPath}` : newWindowFolder;
  const whereOptions: [string, string][] = [
    ...STANDARD_FOLDERS,
    ...folders.map(p => [`path:${p}`, customLocations.find(l => l.path === p)?.name ?? shortDir(p)] as [string, string]),
  ];

  return (
    <>
      <Group title="Default folder app">
        <FolderDefault />
      </Group>
      <Group title="New windows" hint={customLocations.length ? undefined : 'Pinned folders are offered here too.'}>
        <Row label="New windows open in" hint="For ⌘N and File → New Window.">
          {id => (
            <Select
              id={id}
              value={where}
              options={whereOptions}
              onChange={v => setPrefs(v.startsWith('path:')
                ? { newWindowFolder: 'path', newWindowPath: v.slice(5) }
                : { newWindowFolder: v as NewWindowFolder })}
            />
          )}
        </Row>
      </Group>
      <Group title="Trash">
        <Row label="Ask before moving to the Trash" hint="Undo (⌘Z) puts things back either way.">
          {id => <Switch id={id} checked={confirmTrash} onChange={on => setPrefs({ confirmTrash: on })} />}
        </Row>
      </Group>
      <Group
        title="Sorting and grouping"
        hint="A folder you sort or group yourself keeps its own. Your home folder and the two levels inside it start sorted by name, without groups; other folders start as set here."
      >
        <Row label="Sort folders by">
          {id => (
            <div className="set-inline">
              <Select id={id} value={defaultSortCol} options={SORT_COLS} onChange={v => setSort(v, defaultSortDir)} />
              <Segmented
                label="Sort direction"
                value={defaultSortDir}
                options={[['asc', 'Ascending'], ['desc', 'Descending']]}
                onChange={v => setSort(defaultSortCol, v)}
              />
            </div>
          )}
        </Row>
        <Row label="Group folders by">
          {id => <Select id={id} value={defaultGroupBy} options={GROUPS} onChange={v => changeSettings({ defaultGroup: v })} />}
        </Row>
        <Row
          label="Folders with their own sort or grouping"
          hint={remembered ? `${remembered} folder${remembered === 1 ? '' : 's'}` : 'None yet'}
        >
          {id => (
            <button id={id} type="button" className="btn btn-ghost btn-sm" disabled={!remembered}
              onClick={() => changeSettings({ clearFolderSorts: true })}>
              Forget All
            </button>
          )}
        </Row>
      </Group>
    </>
  );
}

function AccentPicker({ id, value }: { id: string; value: Accent }) {
  return (
    <div id={id} className="set-swatches" role="radiogroup" aria-label="Accent color">
      {ACCENTS.map(([a, name, color]) => (
        <button
          key={a}
          type="button"
          role="radio"
          aria-checked={value === a}
          aria-label={name}
          title={name}
          className={`set-swatch${value === a ? ' on' : ''}${a === 'system' ? ' multi' : ''}`}
          style={color ? { background: color } : undefined}
          onClick={() => setPrefs({ accent: a })}
        />
      ))}
    </div>
  );
}

const SPACING_HINT: Record<Spacing, string> = {
  tight: 'Most files on screen: shorter rows, less room around the list.',
  standard: 'Rows, the sidebar and the room around the list.',
  relaxed: 'Taller rows and a little more room around the list.',
  roomy: 'Tallest rows, and the most room around the list and sidebar.',
};

function AppearancePane() {
  const p = usePrefs();
  // One date, shown in each format: last year's, so the year shows too.
  const now = new Date();
  const sample = Math.floor(new Date(now.getFullYear() - 1, 10, 3, 15, 45).getTime() / 1000);
  const dateOptions: [DateFormat, string][] = (['short', 'numeric', 'iso'] as DateFormat[])
    .map(f => [f, formatDate(sample, { relativeDates: false, dateFormat: f, clock24: p.clock24 })]);
  const recent = Math.floor(Date.now() / 1000) - 600;
  const accentName = ACCENTS.find(([a]) => a === p.accent)?.[1];
  return (
    <>
      <Group title="Look">
        <Row label="Appearance" hint={p.appearance === 'system' ? 'Follows macOS.' : undefined}>
          {id => (
            <Segmented<Appearance>
              id={id}
              label="Appearance"
              value={p.appearance}
              options={[['system', 'Automatic'], ['light', 'Light'], ['dark', 'Dark']]}
              onChange={v => setPrefs({ appearance: v })}
            />
          )}
        </Row>
        <Row label="Accent color" hint={p.accent === 'system' ? 'Your Mac’s accent color.' : accentName}>
          {id => <AccentPicker id={id} value={p.accent} />}
        </Row>
      </Group>
      <Group
        title="Size and spacing"
        hint="Open windows change as you choose. Compact layout (View menu) tightens any spacing further."
      >
        <Row label="Interface size" hint="Text, icons and controls in file windows and dialogs.">
          {id => (
            <Segmented
              id={id}
              label="Interface size"
              value={String(p.uiScale)}
              options={UI_SCALES.map(z => [String(z), `${Math.round(z * 100)}%`] as [string, string])}
              onChange={v => setPrefs({ uiScale: Number(v) })}
            />
          )}
        </Row>
        <Row label="Spacing" hint={SPACING_HINT[p.spacing]}>
          {id => (
            <Segmented<Spacing>
              id={id}
              label="Spacing"
              value={p.spacing}
              options={[['tight', 'Tight'], ['standard', 'Standard'], ['relaxed', 'Relaxed'], ['roomy', 'Roomy']]}
              onChange={v => setPrefs({ spacing: v })}
            />
          )}
        </Row>
        <Row label="Corners" hint="The file list, sidebar, menus and dialogs.">
          {id => (
            <Segmented<Corners>
              id={id}
              label="Corners"
              value={p.corners}
              options={[['square', 'Square'], ['standard', 'Standard'], ['round', 'Round']]}
              onChange={v => setPrefs({ corners: v })}
            />
          )}
        </Row>
      </Group>
      <Group
        title="Names, sizes and dates"
        hint={<>In the list: <b className="set-sample">{p.showExtensions ? 'Report.pdf' : 'Report'}</b> · <b className="set-sample">{formatSize(1_500_000, false, p.sizeUnits)}</b> · <b className="set-sample">{formatDate(recent, p)}</b></>}
      >
        <Row label="Show all filename extensions" hint="Off: “Report.pdf” shows as “Report”. Renaming shows the whole name.">
          {id => <Switch id={id} checked={p.showExtensions} onChange={on => setPrefs({ showExtensions: on })} />}
        </Row>
        <Row label="File sizes">
          {id => (
            <Select<SizeUnits>
              id={id}
              value={p.sizeUnits}
              options={[['binary', '1 KB = 1,024 bytes'], ['decimal', '1 KB = 1,000 bytes (as Finder)']]}
              onChange={v => setPrefs({ sizeUnits: v })}
            />
          )}
        </Row>
        <Row label="Dates">
          {id => <Select id={id} value={p.dateFormat} options={dateOptions} onChange={v => setPrefs({ dateFormat: v })} />}
        </Row>
        <Row label="Say “Today” and “Yesterday”">
          {id => <Switch id={id} checked={p.relativeDates} onChange={on => setPrefs({ relativeDates: on })} />}
        </Row>
        <Row label="24-hour clock">
          {id => <Switch id={id} checked={p.clock24} onChange={on => setPrefs({ clock24: on })} />}
        </Row>
      </Group>
    </>
  );
}

/** The built-in places, for when the Mac's own list hasn't loaded yet. */
const BUILT_IN: [string, string][] = [
  ['home', 'Home'], ['desktop', 'Desktop'], ['documents', 'Documents'], ['downloads', 'Downloads'],
  ['pictures', 'Pictures'], ['music', 'Music'], ['movies', 'Movies'], ['drive', 'Macintosh HD'],
];

function SidebarPane() {
  const customLocations = useAppStore(s => s.customLocations);
  const quickLocations = useAppStore(s => s.quickLocations);
  const hidden = usePrefs(s => s.sidebarHidden);
  useEffect(() => {
    if (!useAppStore.getState().quickLocations.length) void useAppStore.getState().loadQuickLocations();
  }, []);
  const places: [string, string][] = [
    ...(quickLocations.length ? quickLocations.map(l => [l.icon, l.name] as [string, string]) : BUILT_IN),
    ['volumes', 'Other disks'],
    ['cloud', 'Cloud storage'],
    ['servers', 'Servers'],
  ];
  const show = (key: string, on: boolean) => {
    const rest = usePrefs.getState().sidebarHidden.filter(h => h !== key);
    setPrefs({ sidebarHidden: on ? rest : [...rest, key] });
  };

  const move = (i: number, by: number) => {
    const next = [...customLocations];
    const [it] = next.splice(i, 1);
    next.splice(i + by, 0, it);
    changeSettings({ customLocations: next });
  };
  const remove = (l: QuickLocation) => changeSettings({ customLocations: customLocations.filter(x => x.path !== l.path) });
  return (
    <>
      <Group title="Show in the sidebar" hint="Disks you plug in are listed under Other disks.">
        {places.map(([key, name]) => (
          <Row key={key} label={name}>
            {id => <Switch id={id} checked={!hidden.includes(key)} onChange={on => show(key, on)} />}
          </Row>
        ))}
      </Group>
      <Group
        title="Pinned folders"
        hint={customLocations.length ? undefined : 'Nothing pinned yet. Right-click a folder and choose Pin to Sidebar.'}
      >
        {customLocations.length === 0 && <div className="set-empty">No pinned folders</div>}
        {customLocations.map((l, i) => (
          <div key={l.path} className="set-row set-list-row">
            <span className="set-pin-icon" aria-hidden="true">
              <Glyph d="M10 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V8a2 2 0 00-2-2h-8l-2-2z" />
            </span>
            <div className="set-row-text">
              <div className="set-label">{l.name}</div>
              <div className="set-row-hint set-path" title={l.path}>{shortDir(l.path)}</div>
            </div>
            <div className="set-control set-icon-btns">
              <button type="button" className="set-icon-btn" aria-label={`Move ${l.name} up`} title="Move Up"
                disabled={i === 0} onClick={() => move(i, -1)}>
                <Glyph d="M7.4 15.4L12 10.8l4.6 4.6L18 14l-6-6-6 6z" />
              </button>
              <button type="button" className="set-icon-btn" aria-label={`Move ${l.name} down`} title="Move Down"
                disabled={i === customLocations.length - 1} onClick={() => move(i, 1)}>
                <Glyph d="M7.4 8.6L12 13.2l4.6-4.6L18 10l-6 6-6-6z" />
              </button>
              <button type="button" className="set-icon-btn danger" aria-label={`Unpin ${l.name}`} title="Unpin"
                onClick={() => remove(l)}>
                <Glyph d="M19 6.4L17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6z" />
              </button>
            </div>
          </div>
        ))}
      </Group>
    </>
  );
}

const SAMPLE_CODE = ['function greet(name) {', '\treturn `Hello, ${name}!`;', '}'];

function EditorPane() {
  const p = usePrefs();
  return (
    <Group title="Text editor" hint="Quick Look and the preview’s editor (⌘E) for code and text files.">
      <Row label="Text size">
        {id => (
          <div className="set-range">
            <input id={id} type="range" min={EDITOR_FONT_MIN} max={EDITOR_FONT_MAX} step={1} value={p.editorFontSize}
              onChange={e => setPrefs({ editorFontSize: Number(e.target.value) })} />
            <span className="set-value">{p.editorFontSize} pt</span>
          </div>
        )}
      </Row>
      <Row label="Wrap long lines" hint="Off: long lines scroll sideways.">
        {id => <Switch id={id} checked={p.editorWrap} onChange={on => setPrefs({ editorWrap: on })} />}
      </Row>
      <Row label="Line numbers">
        {id => <Switch id={id} checked={p.editorLineNumbers} onChange={on => setPrefs({ editorLineNumbers: on })} />}
      </Row>
      <Row label="Tab width" hint="How wide a tab shows, and how far Tab indents.">
        {id => (
          <Segmented
            id={id}
            label="Tab width"
            value={String(p.editorTabSize)}
            options={[['2', '2'], ['4', '4'], ['8', '8']]}
            onChange={v => setPrefs({ editorTabSize: Number(v) })}
          />
        )}
      </Row>
      <div className="set-code-sample" aria-hidden="true" style={{ fontSize: p.editorFontSize, tabSize: p.editorTabSize }}>
        {SAMPLE_CODE.map((line, i) => (
          <div key={i}>{p.editorLineNumbers && <span className="set-code-ln">{i + 1}</span>}{line}</div>
        ))}
      </div>
    </Group>
  );
}

function TerminalPane() {
  const { terminals, preferredTerminal, agentProfiles, commandsOnPath } = useAppStore();
  const ai = useAiProvider();
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const commandTerminals = terminals.filter(t => t.supports_command);
  const setProfiles = (next: AgentProfile[]) => changeSettings({ agentProfiles: next });
  const add = () => {
    if (!name.trim() || !command.trim()) return;
    const id = `p-${Date.now().toString(36)}`;
    setProfiles([...agentProfiles, { id, name: name.trim(), command: command.trim(), terminal: 'auto' }]);
    setName('');
    setCommand('');
  };
  return (
    <>
      <Group title="Terminal">
        <Row label="Open terminals in" hint="For Open in Terminal, and for launchers set to Automatic.">
          {id => (
            <Select
              id={id}
              value={preferredTerminal}
              options={[['auto', 'Automatic'], ...terminals.map(t => [t.id, t.name] as [string, string])]}
              onChange={v => changeSettings({ preferredTerminal: v })}
            />
          )}
        </Row>
      </Group>
      <Group
        title="Agent launchers"
        hint="Each runs its command in a terminal at the folder: from the toolbar’s terminal menu, and as “Open … Here” when you right-click a folder."
      >
        {agentProfiles.length === 0 && <div className="set-empty">No launchers</div>}
        {agentProfiles.map(p => {
          const found = commandsOnPath.has(profileBin(p.command));
          return (
            <div key={p.id} className="set-row set-list-row">
              <span className={`set-dot${found ? ' on' : ''}`} title={found ? 'Installed' : 'Not found on this Mac'} aria-hidden="true" />
              <div className="set-row-text">
                <div className="set-label">{p.name}{!found && <span className="set-tag">Not found</span>}</div>
                <code className="set-row-hint set-code" title={p.command}>{p.command}</code>
              </div>
              <div className="set-control set-icon-btns">
                <select
                  className="modal-input set-select set-select-sm"
                  aria-label={`Terminal for ${p.name}`}
                  value={p.terminal}
                  onChange={e => setProfiles(agentProfiles.map(x => (x.id === p.id ? { ...x, terminal: e.target.value } : x)))}
                >
                  <option value="auto">Automatic</option>
                  {commandTerminals.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
                <button type="button" className="set-icon-btn danger" aria-label={`Remove ${p.name}`} title="Remove"
                  onClick={() => setProfiles(agentProfiles.filter(x => x.id !== p.id))}>
                  <Glyph d="M19 6.4L17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6z" />
                </button>
              </div>
            </div>
          );
        })}
        <div className="set-row set-add">
          <input className="modal-input" placeholder="Name, e.g. Aider" aria-label="New launcher name"
            value={name} onChange={e => setName(e.target.value)} spellCheck={false} />
          <input className="modal-input set-grow" placeholder="Command, e.g. aider --model o3" aria-label="New launcher command"
            value={command} onChange={e => setCommand(e.target.value)} spellCheck={false}
            onKeyDown={e => { if (e.key === 'Enter') add(); }} />
          <button type="button" className="btn btn-ghost btn-sm" disabled={!name.trim() || !command.trim()} onClick={add}>Add</button>
        </div>
      </Group>
      <Group
        title="AI features use"
        hint="Smart Rename, Auto-Tag, Ask AI, Explain This Project and Folder Rules all use this."
      >
        <div className="set-ai"><AiProviderBar ai={ai} /></div>
      </Group>
    </>
  );
}

type PrintPrefs = { printer?: string; paper?: string; gray?: boolean; quality?: string; sides?: 'off' | 'on' | 'hand' };

/** What the app remembers between uses, kept only on this Mac. */
function PrivacyPane() {
  const [tags, setTags] = useState<string[]>(() => readJSON<string[]>(TAG_MEMORY, []));
  const [print, setPrint] = useState<PrintPrefs>(() => readJSON<PrintPrefs>(PRINT_PREFS, {}));
  const [sig, setSig] = useState<string | null>(() => readLS(SIG_KEY));
  const sides = { off: 'One-sided', on: 'Two-sided', hand: 'Two-sided by hand' } as const;
  const printBits = [
    print.printer?.replace(/_/g, ' '),
    print.paper,
    print.sides && sides[print.sides],
    print.gray ? 'Black & white' : undefined,
    print.quality,
  ].filter(Boolean);
  return (
    <Group title="Remembered on this Mac" hint="Nothing here leaves your Mac. Forgetting can’t be undone.">
      <Row label="Saved signature" hint={sig ? 'Sign PDF offers it.' : 'None. Sign a PDF and tick “Remember this signature”.'}>
        {id => (
          <div className="set-inline">
            {sig && <img className="set-sig" src={sig} alt="Your saved signature" />}
            <button id={id} type="button" className="btn btn-ghost btn-sm" disabled={!sig}
              onClick={() => { writeLS(SIG_KEY, null); setSig(null); }}>
              Delete
            </button>
          </div>
        )}
      </Row>
      <Row
        label="Auto-Tag’s tags"
        hint={tags.length
          ? tags.slice(0, 8).join(', ') + (tags.length > 8 ? `, and ${tags.length - 8} more` : '')
          : 'None yet. Tags Auto-Tag gives are offered again, so files get the same names for the same things.'}
      >
        {id => (
          <button id={id} type="button" className="btn btn-ghost btn-sm" disabled={!tags.length}
            onClick={() => { writeLS(TAG_MEMORY, null); setTags([]); }}>
            Forget
          </button>
        )}
      </Row>
      <Row label="Print’s choices" hint={printBits.length ? printBits.join(' · ') : 'None yet. Print remembers the printer, paper and sides you pick.'}>
        {id => (
          <button id={id} type="button" className="btn btn-ghost btn-sm" disabled={!printBits.length}
            onClick={() => { writeLS(PRINT_PREFS, null); setPrint({}); }}>
            Forget
          </button>
        )}
      </Row>
    </Group>
  );
}

function ShortcutsPane() {
  return (
    <>
      {SHORTCUTS.map(([section, rows]) => (
        <Group key={section} title={section}>
          {rows.map(([what, keys]) => (
            <div key={what} className="set-row set-key-row">
              <span className="set-label">{what}</span>
              <span className="set-keys">
                {keys.map(k => <kbd key={k}>{k}</kbd>)}
              </span>
            </div>
          ))}
        </Group>
      ))}
    </>
  );
}

// ── The window ────────────────────────────────────────────────

export function SettingsModal({ initial, onClose }: { initial?: SettingsTab; onClose: () => void }) {
  const [tab, setTab] = useState<SettingsTab>(initial ?? 'general');
  useEffect(() => { if (initial) setTab(initial); }, [initial]);

  // This window's store was loaded when it was made: read what's saved now,
  // and again whenever it comes back to the front.
  useEffect(() => {
    reloadSettingsIntoStore();
    reloadPrefs();
    void useAppStore.getState().loadLaunchInfo();
    const onFocus = () => { reloadSettingsIntoStore(); reloadPrefs(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  const pane = {
    general: <GeneralPane />,
    appearance: <AppearancePane />,
    sidebar: <SidebarPane />,
    editor: <EditorPane />,
    terminal: <TerminalPane />,
    privacy: <PrivacyPane />,
    shortcuts: <ShortcutsPane />,
  }[tab];

  return (
    <Modal title="Settings" onClose={onClose} className="settings-modal">
      <div className="settings-layout">
        <nav className="settings-nav" role="tablist" aria-label="Settings" aria-orientation="vertical">
          {TABS.map(([id, label, icon]) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`set-tab-${id}`}
              aria-selected={tab === id}
              aria-controls="set-pane"
              className={`settings-tab${tab === id ? ' on' : ''}`}
              onClick={() => setTab(id)}
              onKeyDown={e => {
                if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                e.preventDefault();
                const i = TABS.findIndex(([t]) => t === tab);
                const next = TABS[(i + (e.key === 'ArrowDown' ? 1 : TABS.length - 1)) % TABS.length][0];
                setTab(next);
                document.getElementById(`set-tab-${next}`)?.focus();
              }}
              tabIndex={tab === id ? 0 : -1}
            >
              <span className="settings-tab-icon"><Glyph d={icon} size={13} /></span>
              {label}
            </button>
          ))}
        </nav>
        <div className="settings-pane" id="set-pane" role="tabpanel" aria-labelledby={`set-tab-${tab}`} key={tab}>
          {pane}
        </div>
      </div>
    </Modal>
  );
}
