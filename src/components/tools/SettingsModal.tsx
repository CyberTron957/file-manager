import { useEffect, useId, useState } from 'react';
import { profileBin, useAppStore } from '../../store';
import { ICON_SIZE_MAX, ICON_SIZE_MIN, ICON_SIZE_STEP } from '../../store/settings';
import { changeSettings, columnWidthsChanged, reloadSettingsIntoStore } from '../../settingsSync';
import { sidebarWidthSaved } from '../../hooks/useSidebarWidth';
import type { AgentProfile, DateField, GroupBy, QuickLocation, SettingsTab, SortCol, SortDir } from '../../types';
import { Modal, shortDir } from './Modal';
import { AiProviderBar, useAiProvider } from './AiShared';
import { TAG_MEMORY } from './AiTools';
import { WORD_LIMIT_KEY } from './DataTools';
import { AGES, LARGE_OLD_AGE_KEY, LARGE_OLD_MIN_KEY, MIN_SIZES } from './FileTools';
import { PDF_THUMB_KEY, PDF_THUMB_MAX, PDF_THUMB_MIN } from './PdfEditor';
import { SIG_KEY } from './PdfTools';
import { PREFS as PRINT_PREFS } from './PrintModal';
import { SHORTCUTS } from './shortcuts';
import '../../styles/settings.css';

/**
 * Settings (⌘,): every customization in one place: what the list shows and
 * how it sorts, the sidebar's pinned folders, terminals and agent launchers,
 * the AI provider, and what the tools remember between uses. A change here
 * applies to every open window at once (settingsSync.ts).
 */

const TABS: [SettingsTab, string, string][] = [
  ['general', 'General', 'M19.4 13a7.5 7.5 0 000-2l2.1-1.6-2-3.5-2.5 1a7.6 7.6 0 00-1.7-1l-.4-2.6h-4l-.4 2.6a7.6 7.6 0 00-1.7 1l-2.5-1-2 3.5L4.6 11a7.5 7.5 0 000 2l-2.1 1.6 2 3.5 2.5-1c.5.4 1.1.7 1.7 1l.4 2.6h4l.4-2.6c.6-.3 1.2-.6 1.7-1l2.5 1 2-3.5-2.1-1.6zM12 15.5a3.5 3.5 0 110-7 3.5 3.5 0 010 7z'],
  ['view', 'View', 'M4 11h5V5H4v6zm0 7h5v-6H4v6zm6 0h5v-6h-5v6zm6 0h5v-6h-5v6zm-6-7h5V5h-5v6zm6-6v6h5V5h-5z'],
  ['sidebar', 'Sidebar', 'M3 5a2 2 0 012-2h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V5zm2 0v14h4V5H5zm6 0v14h8V5h-8z'],
  ['terminal', 'Terminal', 'M20 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V6a2 2 0 00-2-2zm0 14H4V8h16v10zm-2-1h-6v-2h6v2zM7.5 17l-1.41-1.41L8.67 13l-2.59-2.59L7.5 9l4 4-4 4z'],
  ['ai', 'AI', 'M12 2l1.5 4.5L18 8l-4.5 1.5L12 14l-1.5-4.5L6 8l4.5-1.5L12 2zm6 10l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9.9-2.6zM6 14l.7 2.1 2.1.7-2.1.7L6 19.6l-.7-2.1-2.1-.7 2.1-.7L6 14z'],
  ['tools', 'Tools', 'M22.7 19l-9.1-9.1c.9-2.3.4-5-1.5-6.9-2-2-5-2.4-7.4-1.3L9 6 6 9 1.6 4.7C.4 7.1.9 10.1 2.9 12.1c1.9 1.9 4.6 2.4 6.9 1.5l9.1 9.1c.4.4 1 .4 1.4 0l2.3-2.3c.5-.4.5-1.1.1-1.4z'],
  ['shortcuts', 'Shortcuts', 'M20 5H4a2 2 0 00-2 2v10a2 2 0 002 2h16a2 2 0 002-2V7a2 2 0 00-2-2zm-9 3h2v2h-2V8zm0 3h2v2h-2v-2zM8 8h2v2H8V8zm0 3h2v2H8v-2zm-1 2H5v-2h2v2zm0-3H5V8h2v2zm9 7H8v-2h8v2zm0-4h-2v-2h2v2zm0-3h-2V8h2v2zm3 3h-2v-2h2v2zm0-3h-2V8h2v2z'],
];

const SORT_COLS: [SortCol, string][] = [
  ['name', 'Name'], ['kind', 'Kind'], ['added', 'Date Added'], ['modified', 'Date Modified'],
  ['created', 'Date Created'], ['opened', 'Date Last Opened'], ['size', 'Size'],
];
const GROUPS: [GroupBy, string][] = [['none', 'None'], ['kind', 'Kind'], ['date', 'Date'], ['size', 'Size'], ['name', 'Name']];
const DATE_FIELDS: [DateField, string][] = [
  ['modified', 'Date Modified'], ['created', 'Date Created'], ['opened', 'Date Last Opened'], ['added', 'Date Added'],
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
/** A remembered number: the value, or `fallback` when none is saved. */
function useStoredNumber(key: string, fallback: number): [number, (n: number) => void] {
  const [v, setV] = useState(() => {
    const raw = readLS(key);
    const n = Number(raw);
    return raw !== null && Number.isFinite(n) ? n : fallback;
  });
  return [v, n => { setV(n); writeLS(key, String(n)); }];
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

function GeneralPane() {
  const { showHidden, foldersFirst, density, dateColumn } = useAppStore();
  return (
    <>
      <Group title="Showing files">
        <Row label="Show hidden files" hint="Names that start with a dot. ⇧⌘. switches them in any window.">
          {id => <Switch id={id} checked={showHidden} onChange={on => changeSettings({ showHidden: on })} />}
        </Row>
        <Row label="Keep folders on top" hint="Folders sort ahead of files, whatever the list is sorted by.">
          {id => <Switch id={id} checked={foldersFirst} onChange={on => changeSettings({ foldersFirst: on })} />}
        </Row>
        <Row label="Compact layout" hint="Tighter rows, and the folder's path in the status bar.">
          {id => <Switch id={id} checked={density === 'compact'} onChange={on => changeSettings({ density: on ? 'compact' : 'comfortable' })} />}
        </Row>
      </Group>
      <Group title="Dates">
        <Row label="Date column shows" hint="While the list is sorted by name, size or kind. Sorting by a date shows that date.">
          {id => <Select id={id} value={dateColumn} options={DATE_FIELDS} onChange={v => changeSettings({ dateColumn: v })} />}
        </Row>
      </Group>
    </>
  );
}

function ViewPane() {
  const { viewMode, iconSize, groupBy, defaultSortCol, defaultSortDir, folderSorts, columnWidths } = useAppStore();
  const remembered = Object.keys(folderSorts).length;
  const setSort = (col: SortCol, dir: SortDir) => changeSettings({ defaultSort: { col, dir } });
  return (
    <>
      <Group title="Every window">
        <Row label="View as">
          {id => (
            <Segmented
              id={id}
              label="View as"
              value={viewMode === 'icons' ? 'icons' : 'details'}
              options={[['details', 'List'], ['icons', 'Icons']]}
              onChange={v => changeSettings({ viewMode: v })}
            />
          )}
        </Row>
        <Row label="Icon size" hint="In icon view. ⌘+ and ⌘− change it too.">
          {id => (
            <div className="set-range">
              <input
                id={id}
                type="range"
                min={ICON_SIZE_MIN}
                max={ICON_SIZE_MAX}
                step={ICON_SIZE_STEP}
                value={iconSize}
                onChange={e => changeSettings({ iconSize: Number(e.target.value) })}
              />
              <span className="set-value">{iconSize} pt</span>
            </div>
          )}
        </Row>
        <Row label="Group by">
          {id => <Select id={id} value={groupBy} options={GROUPS} onChange={v => changeSettings({ groupBy: v })} />}
        </Row>
      </Group>
      <Group
        title="Sorting"
        hint="A folder you sort yourself keeps its own sort. Every other folder uses the one above."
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
        <Row
          label="Folders with their own sort"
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
      <Group title="Columns">
        <Row label="Column widths" hint="The Size and date columns in list view.">
          {id => (
            <button id={id} type="button" className="btn btn-ghost btn-sm" disabled={!columnWidthsChanged(columnWidths)}
              onClick={() => changeSettings({ resetColumnWidths: true })}>
              Reset
            </button>
          )}
        </Row>
      </Group>
    </>
  );
}

function SidebarPane() {
  const customLocations = useAppStore(s => s.customLocations);
  const [widthSaved, setWidthSaved] = useState(sidebarWidthSaved);
  const move = (i: number, by: number) => {
    const next = [...customLocations];
    const [it] = next.splice(i, 1);
    next.splice(i + by, 0, it);
    changeSettings({ customLocations: next });
  };
  const remove = (l: QuickLocation) => changeSettings({ customLocations: customLocations.filter(x => x.path !== l.path) });
  return (
    <>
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
      <Group title="Size">
        <Row label="Sidebar width" hint="Drag the sidebar's edge to change it; double-click the edge to reset one window.">
          {id => (
            <button id={id} type="button" className="btn btn-ghost btn-sm" disabled={!widthSaved}
              onClick={() => { changeSettings({ resetSidebarWidth: true }); setWidthSaved(false); }}>
              Reset
            </button>
          )}
        </Row>
      </Group>
    </>
  );
}

function TerminalPane() {
  const { terminals, preferredTerminal, agentProfiles, commandsOnPath } = useAppStore();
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
        hint="Each runs its command in a terminal at the folder: from the toolbar's terminal menu, and as “Open … Here” when you right-click a folder."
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
    </>
  );
}

function AiPane() {
  const ai = useAiProvider();
  const [tags, setTags] = useState<string[]>(() => readJSON<string[]>(TAG_MEMORY, []));
  return (
    <>
      <Group
        title="AI features use"
        hint="Smart Rename, Auto-Tag, Ask AI, Explain This Project and Folder Rules all use this."
      >
        <div className="set-ai"><AiProviderBar ai={ai} /></div>
      </Group>
      <Group title="Auto-Tag" hint="Tags Auto-Tag gave before are offered again, so files get the same names for the same things.">
        <Row label="Remembered tags" hint={tags.length ? tags.slice(0, 8).join(', ') + (tags.length > 8 ? `, and ${tags.length - 8} more` : '') : 'None yet'}>
          {id => (
            <button id={id} type="button" className="btn btn-ghost btn-sm" disabled={!tags.length}
              onClick={() => { writeLS(TAG_MEMORY, null); setTags([]); }}>
              Forget
            </button>
          )}
        </Row>
      </Group>
    </>
  );
}

type PrintPrefs = { printer?: string; paper?: string; gray?: boolean; quality?: string; sides?: 'off' | 'on' | 'hand' };

function ToolsPane() {
  const [print, setPrint] = useState<PrintPrefs>(() => readJSON<PrintPrefs>(PRINT_PREFS, {}));
  const [sig, setSig] = useState<string | null>(() => readLS(SIG_KEY));
  const [minMb, setMinMb] = useStoredNumber(LARGE_OLD_MIN_KEY, 100);
  const [age, setAge] = useStoredNumber(LARGE_OLD_AGE_KEY, 0);
  const [limit, setLimit] = useStoredNumber(WORD_LIMIT_KEY, 0);
  const [thumb, setThumb] = useStoredNumber(PDF_THUMB_KEY, 112);
  const sides = { off: 'One-sided', on: 'Two-sided', hand: 'Two-sided by hand' } as const;
  const printBits = [
    print.printer?.replace(/_/g, ' '),
    print.paper,
    print.sides && sides[print.sides],
    print.gray ? 'Black & white' : undefined,
    print.quality,
  ].filter(Boolean);
  return (
    <>
      <Group title="Print">
        <Row label="Remembered choices" hint={printBits.length ? printBits.join(' · ') : 'None yet. Print remembers the printer, paper and sides you pick.'}>
          {id => (
            <button id={id} type="button" className="btn btn-ghost btn-sm" disabled={!printBits.length}
              onClick={() => { writeLS(PRINT_PREFS, null); setPrint({}); }}>
              Forget
            </button>
          )}
        </Row>
      </Group>
      <Group title="Sign PDF">
        <Row label="Saved signature" hint={sig ? undefined : 'None. Sign a PDF and tick “Remember this signature”.'}>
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
      </Group>
      <Group title="Large & Old Files" hint="What the dialog looks for when it opens.">
        <Row label="Larger than">
          {id => <Select id={id} value={minMb} options={MIN_SIZES} onChange={setMinMb} />}
        </Row>
        <Row label="Not opened for">
          {id => <Select id={id} value={age} options={AGES} onChange={setAge} />}
        </Row>
      </Group>
      <Group title="Word Count">
        <Row label="Word limit" hint="Shows how far over or under it a text is. Leave empty for none.">
          {id => (
            <input id={id} className="modal-input tool-num set-num" type="number" min={0} placeholder="None"
              value={limit || ''} onChange={e => setLimit(Math.max(0, Number(e.target.value) || 0))} />
          )}
        </Row>
      </Group>
      <Group title="Edit Pages (PDF)">
        <Row label="Page thumbnail size">
          {id => (
            <div className="set-range">
              <input id={id} type="range" min={PDF_THUMB_MIN} max={PDF_THUMB_MAX} step={4} value={thumb}
                onChange={e => setThumb(Number(e.target.value))} />
              <span className="set-value">{thumb} pt</span>
            </div>
          )}
        </Row>
      </Group>
    </>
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
    void useAppStore.getState().loadLaunchInfo();
    const onFocus = () => reloadSettingsIntoStore();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  const pane = {
    general: <GeneralPane />,
    view: <ViewPane />,
    sidebar: <SidebarPane />,
    terminal: <TerminalPane />,
    ai: <AiPane />,
    tools: <ToolsPane />,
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
