import { invoke } from '@tauri-apps/api/core';
import type { AgentProfile, TerminalInfo } from '../../types';
import type { SliceCreator } from '../types';
import { loadSettings, persistSettings } from '../settings';
import { archiveSplit } from '../../utils';

/**
 * A terminal can't cd into a virtual archive path — drop back to the
 * directory containing the archive file instead.
 */
function launchableDir(path: string): string {
  const inside = archiveSplit(path);
  if (!inside) return path;
  const parent = inside.archive.slice(0, inside.archive.lastIndexOf('/'));
  return parent || '/';
}

let profileCounter = 0;
const nextProfileId = () => `p-${Date.now().toString(36)}-${++profileCounter}`;

/** First word of a profile's command — what `command -v` checks. */
export function profileBin(command: string): string {
  return command.trim().split(/\s+/)[0] ?? '';
}

/**
 * Picks the terminal to actually use. `requested` may be a profile's choice
 * ('auto' or an id); a command launch additionally requires
 * `supports_command`, so Warp is skipped when an agent needs to start.
 */
function resolveTerminal(
  terminals: TerminalInfo[],
  preferred: string,
  requested: string,
  forCommand: boolean,
): string {
  const pick = (id: string) => {
    const t = terminals.find(x => x.id === id);
    return t && (!forCommand || t.supports_command) ? t.id : null;
  };
  if (requested !== 'auto') return pick(requested) ?? 'terminal';
  if (preferred !== 'auto') {
    const t = pick(preferred);
    if (t) return t;
  }
  const first = terminals.find(t => !forCommand || t.supports_command);
  return first?.id ?? 'terminal';
}

export interface AgentsSlice {
  /** Installed terminals, preference-ordered, from `list_terminals`. */
  terminals: TerminalInfo[];
  /** Binaries that resolved on PATH (claude, codex, gemini, custom). */
  commandsOnPath: Set<string>;
  agentProfiles: AgentProfile[];
  preferredTerminal: string;
  agentMenuOpen: boolean;
  profilesModalOpen: boolean;

  /** Fetches terminals + probes profile binaries. Called once at boot. */
  loadLaunchInfo: () => Promise<void>;
  setPreferredTerminal: (id: string) => void;
  setAgentMenuOpen: (open: boolean) => void;
  setProfilesModalOpen: (open: boolean) => void;
  addAgentProfile: (name: string, command: string) => void;
  removeAgentProfile: (id: string) => void;
  setProfileTerminal: (id: string, terminal: string) => void;
  /** True when the profile's binary was found on PATH. */
  profileInstalled: (p: AgentProfile) => boolean;
  /** Launches a profile's command in its terminal at `dir` (or cwd). */
  launchAgent: (profileId: string, dir?: string) => Promise<void>;
  /** Opens a bare terminal at `dir` — `terminal` id, else preferred/auto. */
  openTerminalAt: (dir: string, terminal?: string) => Promise<void>;
}

export const createAgentsSlice: SliceCreator<AgentsSlice> = (set, get) => {
  // A slice can't read its own fields via get() while being constructed,
  // so the persisted halves are loaded directly, same as the view slice.
  const initial = loadSettings();

  return {
    terminals: [],
    commandsOnPath: new Set(),
    agentProfiles: initial.agentProfiles,
    preferredTerminal: initial.preferredTerminal,
    agentMenuOpen: false,
    profilesModalOpen: false,

    loadLaunchInfo: async () => {
      try {
        const terminals: TerminalInfo[] = await invoke('list_terminals');
        set({ terminals });
      } catch {
        // Outside the app shell — keep the Terminal.app fallback.
      }
      try {
        const bins = get().agentProfiles.map(p => profileBin(p.command)).filter(Boolean);
        const found: string[] = await invoke('check_commands', { names: bins });
        set({ commandsOnPath: new Set(found) });
      } catch {
        // No bridge — profiles all show as unavailable, still launchable.
      }
    },

    setPreferredTerminal: (id) => {
      set({ preferredTerminal: id });
      persistSettings(get());
    },

    setAgentMenuOpen: (open) => set({ agentMenuOpen: open }),
    setProfilesModalOpen: (open) => set({ profilesModalOpen: open }),

    addAgentProfile: (name, command) => {
      const trimmed = name.trim();
      if (!trimmed || !command.trim()) return;
      set(s => ({
        agentProfiles: [
          ...s.agentProfiles,
          { id: nextProfileId(), name: trimmed, command: command.trim(), terminal: 'auto' },
        ],
      }));
      persistSettings(get());
      // Probe the new binary so the menu dot updates immediately.
      try {
        void invoke<string[]>('check_commands', { names: [profileBin(command)] })
          .then(found => set(s => ({ commandsOnPath: new Set([...s.commandsOnPath, ...found]) })))
          .catch(() => {});
      } catch {
        // No bridge — the profile still saves.
      }
    },

    removeAgentProfile: (id) => {
      set(s => ({ agentProfiles: s.agentProfiles.filter(p => p.id !== id) }));
      persistSettings(get());
    },

    setProfileTerminal: (id, terminal) => {
      set(s => ({
        agentProfiles: s.agentProfiles.map(p => (p.id === id ? { ...p, terminal } : p)),
      }));
      persistSettings(get());
    },

    profileInstalled: (p) => {
      const bin = profileBin(p.command);
      return bin !== '' && get().commandsOnPath.has(bin);
    },

    launchAgent: async (profileId, dir) => {
      const s = get();
      const profile = s.agentProfiles.find(p => p.id === profileId);
      const target = dir ?? s.currentPath;
      if (!profile || !target) return;
      const launchDir = launchableDir(target);
      const terminal = resolveTerminal(s.terminals, s.preferredTerminal, profile.terminal, true);
      try {
        await invoke('launch_in_terminal', { dir: launchDir, command: profile.command, terminal });
      } catch (e) {
        s.addToast(`Launch failed: ${String(e)}`, 'error');
      }
    },

    openTerminalAt: async (dir, terminal) => {
      const s = get();
      const id = resolveTerminal(s.terminals, s.preferredTerminal, terminal ?? 'auto', false);
      try {
        await invoke('launch_in_terminal', { dir: launchableDir(dir), command: null, terminal: id });
      } catch (e) {
        s.addToast(`Cannot open terminal: ${String(e)}`, 'error');
      }
    },
  };
};
