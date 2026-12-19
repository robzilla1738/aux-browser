// Settings → Experiments → Playbooks: manage compiled fast actions and live Teach recording.
import {t} from '../../strings/t.ts';
import type {Env} from '../env.ts';
import {BackLink, Page} from '../kit/Kit.tsx';
import {PlaybooksSection} from './PlaybooksSection.tsx';

export function PlaybooksPage({env}: {env: Env}) {
  return (
    <Page title={t('Playbooks')} lead={env.query.get('from') === 'experiments' && <BackLink label={t('Back to Experiments')} onPress={() => env.navigate('experiments')} />}>
      <PlaybooksSection env={env} hidesHeading />
    </Page>
  );
}
