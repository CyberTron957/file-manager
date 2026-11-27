/**
 * Every keyboard shortcut, for Settings → Shortcuts (Help → Keyboard
 * Shortcuts). Keep in step with App.tsx's key handler and the menu bar
 * (src-tauri/src/appmenu.rs).
 */
export const SHORTCUTS: [string, [string, string[]][]][] = [
  ['Files', [
    ['Open', ['↵', '⌘↓', '⌘O']],
    ['Quick Look', ['Space', '⌘Y']],
    ['Rename', ['F2']],
    ['Get Info', ['⌘I']],
    ['New Folder', ['⇧⌘N']],
    ['New File', ['⌥⌘N']],
    ['Move to Trash', ['⌘⌫']],
    ['Print', ['⌘P']],
    ['Save the file being edited', ['⌘S']],
    ['Edit in the preview', ['⌘E']],
    ['Right-click menu, from the keyboard', ['⇧F10', '⌃↵']],
  ]],
  ['Edit', [
    ['Undo', ['⌘Z']],
    ['Redo', ['⇧⌘Z']],
    ['Cut', ['⌘X']],
    ['Copy', ['⌘C']],
    ['Paste', ['⌘V']],
    ['Copy Path', ['⌥⌘C']],
    ['Select All', ['⌘A']],
    ['Search this folder', ['⌘F', '/']],
    ['Find a file anywhere, by describing it', ['⌘K']],
  ]],
  ['Go', [
    ['Back', ['⌘[', '⌥←']],
    ['Forward', ['⌘]', '⌥→']],
    ['Enclosing Folder', ['⌘↑', '⌥↑']],
    ['Go to Folder (type a path)', ['⌘L']],
    ['Home', ['⇧⌘H']],
    ['Desktop', ['⇧⌘D']],
    ['Documents', ['⇧⌘O']],
    ['Downloads', ['⌥⌘L']],
    ['Applications', ['⇧⌘A']],
    ['Refresh', ['⌘R', 'F5']],
  ]],
  ['View', [
    ['as List', ['⌘1']],
    ['as Icons', ['⌘2']],
    ['Show or hide hidden files', ['⇧⌘.']],
    ['Bigger icons', ['⌘+']],
    ['Smaller icons', ['⌘−']],
    ['Git panel', ['⇧⌘G']],
    ['Full screen', ['⌃⌘F']],
  ]],
  ['Windows and tabs', [
    ['New Window', ['⌘N']],
    ['New Tab', ['⌘T']],
    ['Close Tab', ['⌘W']],
    ['Close Window', ['⇧⌘W']],
    ['Next Tab', ['⇧⌘]', '⌃⇥']],
    ['Previous Tab', ['⇧⌘[', '⌃⇧⇥']],
    ['Minimize', ['⌘M']],
    ['Settings', ['⌘,']],
    ['Hide Files', ['⌘H']],
    ['Quit', ['⌘Q']],
  ]],
];
