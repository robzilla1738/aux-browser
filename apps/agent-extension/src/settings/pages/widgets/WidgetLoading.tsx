import {t} from '../../../strings/t.ts';
import {CardPlaceholder} from '../../../widgets/Placeholder.tsx';
import type {Env} from '../../env.ts';
import {BackLink, Group, Skeleton} from '../../kit/Kit.tsx';
import {SectionMark, usePageItem} from '../../shell/marks.tsx';
import './widgets.css';

export function WidgetLoading({env}: {env: Env}) {
  const item = usePageItem();
  const create = env.query.has('create');
  const edit = ['edit', 'import', 'manual', 'template'].some(key => env.query.has(key));
  const back = create || edit;
  return <div className="wgt-settings" aria-busy aria-label={t('Loading widgets…')}>
    {(back || env.query.get('from') === 'experiments') && <BackLink label={back ? t('Widgets') : t('Experiments')} onPress={() => env.navigate(back ? 'experiments/widgets' : 'experiments')} />}
    <header className="settings-title">
      {item && <SectionMark id={item} size="page" />}
      {edit ? <Skeleton width="36%" height={28} /> : <h1>{create ? t('Create a widget') : t('Widgets')}</h1>}
      <div className="wgt-tools"><Skeleton width={edit || create ? 72 : 150} height={26} /></div>
    </header>
    <div className="settings-body">
      {edit ? <div className="wgt-stage" data-mini="false">
        <div className="wgt-preview">{[false, true].map(mini => <figure key={String(mini)}>
          <CardPlaceholder compact={mini} />
          <figcaption>{mini ? t('Mini') : t('New Tab')}</figcaption>
        </figure>)}</div>
      </div> : create ? <Skeleton width="100%" height={184} /> : <div className="wgt-between">
        <Skeleton width={186} height={36} />
        {!env.query.has('discover') && <Skeleton width={126} height={32} />}
      </div>}
      {create || env.query.has('discover') ? <div className="wgt-gallery">
        {[0, 1, 2, 3].map(index => <div className="wgt-example" key={index}>
          <CardPlaceholder />
          <Skeleton width="52%" height={18} />
        </div>)}
      </div> : <div className="settings-groups"><Group>
        {[38, 47, 31].map(width => <div className="settings-row" key={width}>
          {!edit && <Skeleton width={34} height={34} />}
          <div className="settings-row__label settings-row__label--skeleton">
            <Skeleton width={width + '%'} height={14} />
            {!edit && <Skeleton width="62%" height={10} />}
          </div>
          <Skeleton width={16} height={16} />
        </div>)}
      </Group>
      {!edit && <Group><div className="settings-row">
        <div className="settings-row__label settings-row__label--skeleton">
          <Skeleton width="27%" height={14} />
          <Skeleton width="58%" height={10} />
        </div>
        <Skeleton width={40} height={20} radius="999px" />
      </div></Group>}
      </div>}
    </div>
  </div>;
}
