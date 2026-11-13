import { useEffect } from 'react';
import { api } from '../lib/api';
import { useApi } from './ui';

/** Checkboxes for the tags already created under Settings. */
export function TagPicker({
  entity, id, value, onChange,
}: {
  entity: string;
  id?: number;
  value: number[];
  onChange: (ids: number[]) => void;
}) {
  const tags = useApi(() => api.tags(), []);
  useEffect(() => {
    if (!id) return;
    api.entityTags(entity, id).then((rows) => onChange(rows.map((tag) => tag.id))).catch(() => {});
  }, [entity, id]);
  const list = tags.data || [];
  if (!list.length) return <p className="muted small field-full">No tags yet. Add them on the General tab.</p>;
  return (
    <div className="field field-full">
      <span>Tags</span>
      <div className="import-file-meta">
        {list.map((tag) => (
          <label key={tag.id} className="checkline">
            <input type="checkbox" checked={value.includes(tag.id)} onChange={() => {
              onChange(value.includes(tag.id) ? value.filter((item) => item !== tag.id) : [...value, tag.id]);
            }} />
            <span>{tag.name}</span>
          </label>
        ))}
      </div>
      <small className="muted">A tagged indexer, client, notification or release profile only applies to books that share a tag.</small>
    </div>
  );
}
