import { api } from '../lib/api';
import { useApi } from './ui';

/** The choices an author (or a new book) needs: how much, which profile, where. */
export interface AuthorSettingsValue {
  monitorPolicy: string;
  qualityProfileId: number | null;
  rootFolderId: number | null;
  releaseProfileId: number | null;
  /** Asked only when adding a book. */
  mediaType?: 'ebook' | 'audiobook';
}

export const DEFAULT_AUTHOR_SETTINGS: AuthorSettingsValue = {
  monitorPolicy: 'all',
  qualityProfileId: null,
  rootFolderId: null,
  releaseProfileId: null,
};

/**
 * The settings block used when an author is added, when one is edited, and when a
 * single book is added. One component so the same questions have the same answers
 * everywhere; the hints live in tooltips so the block stays short enough to sit
 * above a list of results.
 */
export function AuthorSettingsFields({ value, onChange, showMonitor = true, showMediaType = false }: {
  value: AuthorSettingsValue;
  onChange: (patch: Partial<AuthorSettingsValue>) => void;
  /** A single book has its own Monitor checkbox; the author policy does not apply. */
  showMonitor?: boolean;
  showMediaType?: boolean;
}) {
  const profiles = useApi(() => api.qualityProfiles(), []);
  const roots = useApi(() => api.rootFolders(), []);
  const releaseProfiles = useApi(() => api.releaseProfiles(), []);
  const mediaType = value.mediaType || 'ebook';

  return (
    <div className="form-grid">
      {showMediaType && (
        <label className="field" title="Ebooks and audiobooks are separate shelves with their own formats.">
          <span>Media type</span>
          <select className="input" value={mediaType}
            onChange={(e) => onChange({ mediaType: e.target.value as 'ebook' | 'audiobook' })}>
            <option value="ebook">Ebook</option>
            <option value="audiobook">Audiobook</option>
          </select>
        </label>
      )}
      {showMonitor && (
        <label className="field" title="Decides which of the books are wanted, and so searched for.">
          <span>Wanted books</span>
          <select className="input" value={value.monitorPolicy}
            onChange={(e) => onChange({ monitorPolicy: e.target.value })}>
            <option value="all">Everything in the bibliography</option>
            <option value="future">Only books not released yet</option>
            <option value="missing">Only books missing a file</option>
            <option value="none">Nothing</option>
          </select>
        </label>
      )}
      <label className="field" title="The formats a release has to be in to be grabbed.">
        <span>Quality profile</span>
        <select className="input" value={value.qualityProfileId ?? ''}
          onChange={(e) => onChange({ qualityProfileId: e.target.value ? Number(e.target.value) : null })}>
          <option value="">Default profile</option>
          {(profiles.data || []).map((profile) => (
            <option key={profile.id} value={profile.id}>{profile.name}</option>
          ))}
        </select>
      </label>
      <label className="field" title="Where the files are filed.">
        <span>Root folder</span>
        <select className="input" value={value.rootFolderId ?? ''}
          onChange={(e) => onChange({ rootFolderId: e.target.value ? Number(e.target.value) : null })}>
          <option value="">Default for the media type</option>
          {(roots.data || [])
            .filter((root) => !showMediaType || root.media_type === mediaType)
            .map((root) => <option key={root.id} value={root.id}>{root.path} ({root.media_type})</option>)}
        </select>
      </label>
      <label className="field" title="Required and preferred words a release must match.">
        <span>Release profile</span>
        <select className="input" value={value.releaseProfileId ?? ''}
          onChange={(e) => onChange({ releaseProfileId: e.target.value ? Number(e.target.value) : null })}>
          <option value="">All enabled profiles</option>
          {(releaseProfiles.data || []).map((profile) => (
            <option key={profile.id} value={profile.id}>{profile.name}</option>
          ))}
        </select>
      </label>
    </div>
  );
}
