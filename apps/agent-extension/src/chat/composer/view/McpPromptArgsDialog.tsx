// An MCP prompt's arguments, asked before its text goes into the composer (`mcp.getPrompt`). The server says which it
// needs; the rest may be left empty.
import {useState} from 'react';
import {Dialog} from '../../../settings/kit/Kit.tsx';
import {t} from '../../../strings/t.ts';
import type {McpPrompt} from '../menus.ts';

export function McpPromptArgsDialog({prompt, onClose, onInsert}: {prompt: McpPrompt; onClose(): void; onInsert(text: string): void}) {
  const fields = prompt.arguments ?? [];
  const [values, setValues] = useState<Record<string, string>>({});
  const [isBusy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const isMissing = fields.some(field => field.required && !values[field.name]?.trim());
  const formId = `mcp-prompt-${prompt.server}-${prompt.name}`;

  async function submit() {
    if (isBusy || isMissing) return;
    setBusy(true);
    setFailure('');
    try {
      const given = Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim() !== ''));
      onInsert((await prompt.load(given)).text);
      onClose();
    } catch (error) {
      setFailure(error instanceof Error && error.message ? error.message : t('Couldn’t get this prompt.'));
      setBusy(false);
    }
  }

  return (
    <Dialog title={prompt.title || prompt.name} description={[prompt.server, prompt.description].filter(Boolean).join(' · ')} isOpen canDismiss={!isBusy} width={440} onClose={onClose} error={failure}
      footer={<>
        <button type="button" className="kit-button kit-button--secondary" disabled={isBusy} onClick={onClose}>{t('Cancel')}</button>
        <button type="submit" form={formId} className="kit-button kit-button--default" aria-busy={isBusy} disabled={isBusy || isMissing}>{t('Insert prompt')}</button>
      </>}>
      <form id={formId} className="composer-prompt-args" onSubmit={event => { event.preventDefault(); void submit(); }}>
        {fields.map((field, index) => (
          <label key={field.name} className="composer-prompt-args__field">
            <span className="composer-prompt-args__name">
              {field.name}
              {field.required ? <span className="composer-prompt-args__required">{t('Required')}</span> : null}
            </span>
            <input className="kit-input" value={values[field.name] ?? ''} disabled={isBusy} required={field.required} autoFocus={index === 0} {...(index === 0 ? {'data-autofocus': true} : {})}
              onChange={event => setValues(current => ({...current, [field.name]: event.target.value}))} />
            {field.description ? <small>{field.description}</small> : null}
          </label>
        ))}
      </form>
    </Dialog>
  );
}
