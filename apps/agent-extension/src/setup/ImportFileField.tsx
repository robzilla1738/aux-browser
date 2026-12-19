import {FileUp} from 'lucide-react';
import {useRef} from 'react';
import {t} from '../strings/t.ts';
import type {ImportFile} from './import.ts';

export function ImportFileField({label, accepts, file, note, className, onChange}: {label: string; accepts: string; file: ImportFile | undefined; note?: string; className: string; onChange(file: ImportFile): void}) {
  const chooser = useRef<HTMLInputElement>(null);
  return (
    <div className={className} role="group" aria-label={label}>
      <span>{label}</span>
      <span className="settings-buttons">
        <button type="button" className="kit-button kit-button--outline kit-button--sm" onClick={() => chooser.current?.click()}>
          <FileUp size={14} strokeWidth={1.75} aria-hidden />
          {t('Choose file…')}
        </button>
        <span className="settings-file-name" title={file?.fileName}>
          {file?.fileName ?? t('No file chosen')}
        </span>
      </span>
      {note ? <small>{note}</small> : null}
      <input
        ref={chooser}
        type="file"
        accept={accepts}
        hidden
        aria-label={label}
        onChange={async event => {
          const picked = event.target.files?.[0];
          event.target.value = '';
          if (picked) onChange({fileName: picked.name, data: await picked.arrayBuffer()});
        }}
      />
    </div>
  );
}
