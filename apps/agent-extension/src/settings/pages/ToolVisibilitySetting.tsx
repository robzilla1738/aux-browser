import {setVisibilityMode, useVisibilityMode, visibilityModes} from '../../chat/frame/tool-visibility.ts';
import {t} from '../../strings/t.ts';
import {Row, Select} from '../kit/Kit.tsx';

export function ToolVisibilitySetting() {
  const value = useVisibilityMode();
  const modes = visibilityModes();
  const title = t('Tool visibility');
  return (
    <Row title={title} description={modes.find(item => item.mode === value)?.description}>
      <Select label={title} value={value} options={modes.map(({mode, label}) => ({value: mode, label}))} onChange={setVisibilityMode} />
    </Row>
  );
}
