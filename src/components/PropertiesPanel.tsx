import { useAppStore } from '../store';
import { FileIcon } from './FileIcon';
import { formatSize, formatDate, getFileType } from '../utils';
import { usePrefs } from '../prefs';

export function PropertiesPanel() {
  const { propertiesPath, propertiesInfo, closeProperties } = useAppStore();
  usePrefs(p => `${p.sizeUnits}${p.relativeDates}${p.dateFormat}${p.clock24}`); // follow Settings

  if (!propertiesPath) return null;

  const fileType = propertiesInfo
    ? getFileType({ is_dir: propertiesInfo.is_dir, ext: propertiesInfo.ext } as any)
    : 'file';

  return (
    // Lives in the main layout beside the list (like the git panel) so it
    // narrows the columns instead of covering Size and Modified.
    <aside className="properties-panel" aria-labelledby="properties-title">
        <div className="properties-header">
          <h2 className="properties-title" id="properties-title">Properties</h2>
          <button type="button" className="properties-close" onClick={closeProperties} title="Close (⌘I)" aria-label="Close properties">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
            </svg>
          </button>
        </div>

        <div className="properties-body">
          {!propertiesInfo ? (
            <div className="properties-loading">
              <div className="spinner" />
            </div>
          ) : (
            <>
              <div className="properties-icon-wrap">
                <FileIcon type={fileType} size={48} />
              </div>

              <div className="properties-name">{propertiesInfo.name}</div>

              <div className="properties-section">
                <div className="properties-section-label">General</div>
                <div className="properties-row">
                  <span className="prop-label">Type</span>
                  <span className="prop-value">
                    {propertiesInfo.is_dir ? 'Folder' : propertiesInfo.ext ? `.${propertiesInfo.ext}` : 'File'}
                  </span>
                </div>
                <div className="properties-row">
                  <span className="prop-label">Size</span>
                  <span className="prop-value">{formatSize(propertiesInfo.size, false)}</span>
                </div>
              </div>

              <div className="properties-section">
                <div className="properties-section-label">Location</div>
                <div className="properties-row">
                  <span className="prop-value" style={{ textAlign: 'left', fontSize: '11px', opacity: 0.75, wordBreak: 'break-all' }}>
                    {propertiesInfo.path}
                  </span>
                </div>
              </div>

              <div className="properties-section">
                <div className="properties-section-label">Dates</div>
                <div className="properties-row">
                  <span className="prop-label">Modified</span>
                  <span className="prop-value">{formatDate(propertiesInfo.modified)}</span>
                </div>
                <div className="properties-row">
                  <span className="prop-label">Created</span>
                  <span className="prop-value">{formatDate(propertiesInfo.created)}</span>
                </div>
              </div>

              <div className="properties-section">
                <div className="properties-section-label">Permissions</div>
                <div className="properties-row">
                  <span className="prop-value" style={{ fontFamily: 'var(--font-mono)', letterSpacing: '0.05em' }}>
                    {propertiesInfo.permissions}
                  </span>
                </div>
              </div>
            </>
          )}
        </div>
    </aside>
  );
}
