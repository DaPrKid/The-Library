import { useState } from 'react';
import { api } from '../lib/api';
import type { MetadataProfile, QualityProfile } from '../lib/api';
import { Modal, toast, useApi } from '../components/ui';

const EBOOK_QUALITIES = ['AZW3', 'EPUB', 'MOBI', 'PDF', 'Unknown Text'];
const AUDIO_QUALITIES = ['M4B', 'MP3', 'FLAC', 'Unknown Audio'];

type QualityDraft = {
  id?: number;
  name: string;
  mediaType: 'ebook' | 'audiobook';
  upgradeAllowed: boolean;
  releasePriority: 'format-first' | 'preferences-first';
  convertTo: string;
  minScore: number;
  qualities: { name: string; enabled: boolean }[];
  scores: { name: string; score: number }[];
};

function draftFrom(profile: QualityProfile): QualityDraft {
  const mediaType = profile.media_type === 'audiobook' ? 'audiobook' : 'ebook';
  const names = mediaType === 'audiobook' ? AUDIO_QUALITIES : EBOOK_QUALITIES;
  const saved = (profile.details?.qualities as { name: string; enabled: boolean }[] | undefined) || [];
  const qualities = (saved.length ? saved.map((item) => item.name) : names).map((name) => ({
    name,
    enabled: saved.find((item) => item.name === name)?.enabled ?? profile.formats.includes(name.toLowerCase().split(' ')[0]),
  }));
  return {
    id: profile.id,
    name: profile.name,
    mediaType,
    upgradeAllowed: profile.upgrade_allowed,
    releasePriority: profile.details?.releasePriority === 'preferences-first' ? 'preferences-first' : 'format-first',
    convertTo: profile.details?.convertTo || '',
    minScore: Number(profile.details?.minScore) || 0,
    qualities,
    scores: profile.details?.scores || [],
  };
}

export function QualityProfileModal({ profile, onClose, onSaved }: {
  profile: QualityProfile; onClose: () => void; onSaved: () => void;
}) {
  const formats = useApi(() => api.customFormats(), []);
  const [draft, setDraft] = useState<QualityDraft>(() => draftFrom(profile));
  const [adding, setAdding] = useState(false);
  const move = (index: number, direction: -1 | 1) => {
    const next = [...draft.qualities];
    const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setDraft({ ...draft, qualities: next });
  };
  const save = async () => {
    const enabled = draft.qualities.filter((item) => item.enabled).map((item) => item.name.toLowerCase().split(' ')[0]);
    try {
      await api.updateProfile(draft.id!, {
        name: draft.name,
        formats: enabled.length ? enabled : ['epub'],
        cutoff: enabled[0] || 'epub',
        upgradeAllowed: draft.upgradeAllowed,
        details: {
          releasePriority: draft.releasePriority,
          convertTo: draft.convertTo,
          minScore: draft.minScore,
          qualities: draft.qualities,
          scores: draft.scores,
        },
      });
      toast('Quality profile saved', 'success');
      onSaved();
      onClose();
    } catch (err) { toast((err as Error).message, 'error'); }
  };
  return (
    <Modal title="Edit Quality Profile" onClose={onClose} wide
      footer={<>
        <button className="btn btn-danger-ghost" type="button" onClick={async () => { await api.deleteProfile(draft.id!); onSaved(); onClose(); }}>Delete</button>
        <span className="modal-spacer" />
        <button className="btn" type="button" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" type="button" onClick={save}>Save</button>
      </>}>
      <div className="profile-modal">
        <div>
          <label className="field"><span>Name</span><input className="input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
          <label className="field checkline"><input type="checkbox" checked={draft.upgradeAllowed} onChange={(e) => setDraft({ ...draft, upgradeAllowed: e.target.checked })} /><span>Upgrades Allowed</span></label>
          <label className="field"><span>Release priority</span>
            <select className="input" value={draft.releasePriority} onChange={(e) => setDraft({ ...draft, releasePriority: e.target.value as QualityDraft['releasePriority'] })}>
              <option value="format-first">File format before preferences (traditional *arr)</option>
              <option value="preferences-first">Preferences before file format</option>
            </select>
          </label>
          <label className="field"><span>Convert To</span>
            <select className="input" value={draft.convertTo} onChange={(e) => setDraft({ ...draft, convertTo: e.target.value })}>
              <option value="">Do not convert</option>
              {(draft.mediaType === 'audiobook' ? AUDIO_QUALITIES : EBOOK_QUALITIES).map((name) => <option key={name}>{name}</option>)}
            </select>
          </label>
          <label className="field"><span>Minimum Custom Format Score</span>
            <input className="input" type="number" value={draft.minScore} onChange={(e) => setDraft({ ...draft, minScore: Number(e.target.value) })} />
          </label>
          <h3>Custom Formats</h3>
          <p className="muted small">Set how much each matching custom format raises or lowers this profile’s score.</p>
          <table className="table">
            <thead><tr><th>Custom Format</th><th>Score</th></tr></thead>
            <tbody>
              {(formats.data || []).map((item) => (
                <tr key={item.id}>
                  <td>{item.name}</td>
                  <td><input className="input" type="number" value={draft.scores.find((row) => row.name === item.name)?.score || 0} onChange={(event) => {
                    const scores = draft.scores.filter((row) => row.name !== item.name).concat({ name: item.name, score: Number(event.target.value) });
                    setDraft({ ...draft, scores });
                  }} /></td>
                </tr>
              ))}
              {(formats.data || []).length === 0 && <tr><td colSpan={2} className="muted">No custom formats yet.</td></tr>}
            </tbody>
          </table>
          <button className="btn btn-sm" type="button" onClick={() => setAdding(true)}>Add a Custom Format</button>
        </div>
        <div>
          <h3>Qualities</h3>
          <p className="muted small">Qualities higher in the list are more preferred.</p>
          {draft.qualities.map((item, index) => (
            <div key={item.name} className="quality-row">
              <label className="checkline"><input type="checkbox" checked={item.enabled} onChange={(e) => {
                const qualities = draft.qualities.map((row, i) => i === index ? { ...row, enabled: e.target.checked } : row);
                setDraft({ ...draft, qualities });
              }} /><span>{item.name}</span></label>
              <span>
                <button className="btn btn-xs" type="button" onClick={() => move(index, -1)} aria-label={`Move ${item.name} up`}>↑</button>
                <button className="btn btn-xs" type="button" onClick={() => move(index, 1)} aria-label={`Move ${item.name} down`}>↓</button>
              </span>
            </div>
          ))}
        </div>
      </div>
      {adding && <CustomFormatModal onClose={() => { setAdding(false); formats.reload(); }} />}
    </Modal>
  );
}

export function CustomFormatModal({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('Selected Audiobook Narrators');
  const [kind, setKind] = useState('narrator');
  const [pattern, setPattern] = useState('');
  const save = async () => {
    try {
      await api.createCustomFormat({ name, mediaType: kind === 'narrator' ? 'audiobook' : 'ebook', conditions: [{ type: kind, pattern }] });
      toast('Custom format saved', 'success');
      onClose();
    } catch (err) { toast((err as Error).message, 'error'); }
  };
  return (
    <Modal title="Add Custom Format" onClose={onClose}
      footer={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="button" onClick={save}>Save</button></>}>
      <label className="field"><span>Name</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label className="field"><span>Condition</span>
        <select className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="narrator">Narrator name</option>
          <option value="dramatized">Dramatized / full-cast</option>
          <option value="regex">Release title regex</option>
        </select>
      </label>
      <label className="field"><span>Pattern</span><input className="input" value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="regex or narrator" /></label>
    </Modal>
  );
}

type MetaDraft = {
  id?: number;
  name: string;
  mediaType: string;
  minPopularity: number;
  minPages: number;
  skipMissingDate: boolean;
  skipMissingIsbn: boolean;
  skipMissingAsin: boolean;
  skipParts: boolean;
  skipSecondary: boolean;
  skipOmnibusWithoutId: boolean;
  skipAllOmnibus: boolean;
  languages: string;
  mustNotContain: string;
};

export function MetadataProfileModal({ profile, onClose, onSaved }: {
  profile: MetadataProfile; onClose: () => void; onSaved: () => void;
}) {
  const audio = profile.media_type === 'audiobook';
  const [draft, setDraft] = useState<MetaDraft>({
    id: profile.id,
    name: profile.name,
    mediaType: profile.media_type,
    minPopularity: profile.min_popularity || 0,
    minPages: profile.min_pages || 0,
    skipMissingDate: profile.skip_missing_date,
    skipMissingIsbn: profile.skip_missing_isbn,
    skipMissingAsin: !!profile.skip_missing_asin,
    skipParts: profile.skip_parts,
    skipSecondary: !!profile.skip_secondary,
    skipOmnibusWithoutId: !!profile.skip_omnibus_without_id,
    skipAllOmnibus: !!profile.skip_all_omnibus,
    languages: profile.languages || 'en',
    mustNotContain: profile.must_not_contain || '',
  });
  const noun = audio ? 'audiobooks' : 'books';
  const save = async () => {
    try {
      await api.updateMetadataProfile(draft.id!, { ...draft, name: draft.name });
      toast('Metadata profile saved', 'success');
      onSaved();
      onClose();
    } catch (err) { toast((err as Error).message, 'error'); }
  };
  return (
    <Modal title="Edit Metadata Profile" onClose={onClose}
      footer={<><button className="btn btn-danger-ghost" type="button" onClick={async () => { await api.deleteMetadataProfile(draft.id!); onSaved(); onClose(); }}>Delete</button><span className="modal-spacer" /><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="button" onClick={save}>Save</button></>}>
      <label className="field"><span>Name</span><input className="input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
      <label className="field"><span>Minimum Popularity</span><input className="input" type="number" value={draft.minPopularity} onChange={(e) => setDraft({ ...draft, minPopularity: Number(e.target.value) })} /></label>
      <label className="field"><span>Minimum Pages</span><input className="input" type="number" value={draft.minPages} onChange={(e) => setDraft({ ...draft, minPages: Number(e.target.value) })} /></label>
      <label className="field checkline"><input type="checkbox" checked={draft.skipMissingDate} onChange={(e) => setDraft({ ...draft, skipMissingDate: e.target.checked })} /><span>Skip {noun} with missing release date</span></label>
      <label className="field checkline"><input type="checkbox" checked={draft.skipMissingIsbn} onChange={(e) => setDraft({ ...draft, skipMissingIsbn: e.target.checked })} /><span>Skip {noun} missing identifier</span></label>
      <label className="field checkline"><input type="checkbox" checked={draft.skipMissingAsin} onChange={(e) => setDraft({ ...draft, skipMissingAsin: e.target.checked })} /><span>Skip {noun} missing ASIN</span></label>
      <label className="field checkline"><input type="checkbox" checked={draft.skipParts} onChange={(e) => setDraft({ ...draft, skipParts: e.target.checked })} /><span>Skip part {noun} and sets</span></label>
      <label className="field checkline"><input type="checkbox" checked={draft.skipSecondary} onChange={(e) => setDraft({ ...draft, skipSecondary: e.target.checked })} /><span>Skip secondary series {noun}</span></label>
      <label className="field checkline"><input type="checkbox" checked={draft.skipOmnibusWithoutId} onChange={(e) => setDraft({ ...draft, skipOmnibusWithoutId: e.target.checked })} /><span>Skip omnibus/collection {noun} without identifiers</span></label>
      {!audio && <label className="field checkline"><input type="checkbox" checked={draft.skipAllOmnibus} onChange={(e) => setDraft({ ...draft, skipAllOmnibus: e.target.checked })} /><span>Skip all omnibus/collection books</span></label>}
      <label className="field"><span>Allowed Languages</span><input className="input" value={draft.languages} onChange={(e) => setDraft({ ...draft, languages: e.target.value })} placeholder="English" /></label>
      <label className="field"><span>Must Not Contain</span><input className="input" value={draft.mustNotContain} onChange={(e) => setDraft({ ...draft, mustNotContain: e.target.value })} placeholder="Sampler, Preview, Box Set" /></label>
      <p className="muted small">These filters run when an author is refreshed. A manual search can still find a book they would hide.</p>
    </Modal>
  );
}

export function MatchingSettings() {
  const settings = useApi(() => api.settings(), []);
  const mode = settings.data?.matchMode || 'balanced';
  const fallback = settings.data?.matchFilenameFallback !== 'false';
  const save = async (next: { matchMode?: string; matchFilenameFallback?: string }) => {
    await api.updateSettings(next);
    settings.reload();
    toast('Matching saved', 'success');
  };
  const cards = [
    { id: 'strict', title: 'Strict', allows: ['Book title', 'Known accurate metadata'], blocks: ['Unknown extra words', 'Conflicting book data', 'Same series, different position'] },
    { id: 'balanced', title: 'Balanced', allows: ['Book title', 'Accurate author / narrator / series info', 'Unrelated extra words'], blocks: ['Another book title fits better', 'Only series-title fields with a different position'] },
    { id: 'loose', title: 'Loose', allows: ['Book title', 'Same series, different position', 'Messy extra words'], blocks: ['Another book title fits better', 'Only series-title fields with a different position'] },
  ];
  return (
    <section className="panel">
      <h2>Matching</h2>
      <p className="muted small">How a file already on disk is matched to a catalogue book.</p>
      <div className="match-modes">
        {cards.map((card) => (
          <button key={card.id} type="button" className={mode === card.id ? 'match-mode is-selected' : 'match-mode'} onClick={() => save({ matchMode: card.id })}>
            <strong>{card.title}</strong>
            <span className="muted small">Allows: {card.allows.join(', ')}</span>
            <span className="muted small">Blocks: {card.blocks.join(', ')}</span>
          </button>
        ))}
      </div>
      <label className="field checkline">
        <input type="checkbox" checked={fallback} onChange={(e) => save({ matchFilenameFallback: e.target.checked ? 'true' : 'false' })} />
        <span>If embedded tags do not match, retry using paths and filenames instead.</span>
      </label>
    </section>
  );
}
