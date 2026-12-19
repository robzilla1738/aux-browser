import {Copy, Download, Link as LinkIcon, Upload} from 'lucide-react';
import {useRef, useState, type ReactNode} from 'react';
import type {WidgetSpec} from '../../../../../shared/widgets.ts';
import {t} from '../../../strings/t.ts';
import {importWidget, shareWidget, widgetLink} from '../../../widgets/sharing.ts';
import type {Env} from '../../env.ts';
import {BackLink, Dialog, Group, Page, Row, Switch} from '../../kit/Kit.tsx';
import {messageOf} from '../../toasts.ts';
import {WIDGETS} from './common.ts';

export function ShareWidget({env, spec, onClose}: {env: Env; spec: WidgetSpec; onClose(): void}) {
  const [error, setError] = useState<string>();
  const [includeContent, setIncludeContent] = useState(false);
  const json = shareWidget(spec, includeContent);
  const share = async (as: 'json' | 'link' | 'file') => {
    try {
      if (as === 'file') env.saveFile('aux-widget.json', json);
      else {
        await env.copy(as === 'link' ? widgetLink(spec, location.href, includeContent) : json);
        env.toaster.show({kind: 'success', title: as === 'link' ? t('Link copied') : t('Widget copied')});
      }
      onClose();
    } catch (reason) {
      setError(messageOf(reason) || t('Could not share this widget.'));
    }
  };
  return <Dialog title={t('Share a copy')} description={t('Here’s what another person would receive.')} isOpen width={520} onClose={onClose} error={error} footer={<>
    <button type="button" className="kit-button kit-button--ghost" onClick={() => void share('file')}><Download size={15} />{t('Save file')}</button>
    <button type="button" className="kit-button kit-button--outline" onClick={() => void share('json')}><Copy size={15} />{t('Copy JSON')}</button>
    <button type="button" className="kit-button kit-button--default" onClick={() => void share('link')}><LinkIcon size={15} />{t('Copy link')}</button>
  </>}>
    <Group>
      <Row title={spec.title} description={t('Layout, fields and suggested schedule. Any custom code is included.')} />
      {spec.source.kind === 'manual' && spec.source.data !== undefined ? <Row title={t('Include manual content')} description={t('Add your text or JSON to the copy.')}>
        <Switch label={t('Include manual content')} isOn={includeContent} onChange={setIncludeContent} />
      </Row> : null}
      <Row title={t('They connect their own data')} description={t('Credentials, live values, model instructions and private links stay here. The copy starts paused and unpinned.')} />
    </Group>
    <p className="wgt-note">{t('Check the contents for private information before sharing.')}</p>
    <pre className="wgt-payload" tabIndex={0}>{json}</pre>
  </Dialog>;
}

function decode(text: string) {
  try {
    return {spec: importWidget(text)};
  } catch (error) {
    return {error: messageOf(error) || t('Choose an Aux widget file or paste a widget link.')};
  }
}

export function ImportWidget({env, children}: {env: Env; children(spec: WidgetSpec): ReactNode}) {
  const file = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(env.query.get('import') ?? '');
  const [review, setReview] = useState(() => text ? decode(text) : undefined);
  async function openFile(selected: File) {
    try {
      const value = await selected.text();
      setText(value);
      setReview(decode(value));
    } catch (error) {
      setReview({error: messageOf(error) || t('Could not read this file.')});
    }
  }
  if (review?.spec) return children(review.spec);
  return <div className="wgt-settings">
    <BackLink label={t('Widgets')} onPress={() => env.navigate(WIDGETS)} />
    <Page title={t('Import a widget')}>
      <Group>
        <Row title={t('Widget link or JSON')} description={t('Review the widget and configure your own connection before you install it.')} isStacked>
          <textarea className="kit-input wgt-code" aria-label={t('Widget link or JSON')} rows={6} value={text} onChange={event => {setText(event.target.value); setReview(undefined);}} />
          {review?.error ? <span className="wgt-error" role="alert">{review.error}</span> : null}
          <div className="wgt-between">
            <input type="file" accept="application/json,.json" ref={file} hidden onChange={event => {
              const selected = event.target.files?.[0];
              if (selected) void openFile(selected);
              event.target.value = '';
            }} />
            <button type="button" className="kit-button kit-button--ghost" onClick={() => file.current?.click()}><Upload size={15} />{t('Choose file')}</button>
            <button type="button" className="kit-button kit-button--default" disabled={!text.trim()} onClick={() => setReview(decode(text))}>{t('Review widget')}</button>
          </div>
        </Row>
      </Group>
    </Page>
  </div>;
}
