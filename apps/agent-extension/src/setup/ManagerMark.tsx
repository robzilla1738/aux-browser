import onePassword from './icons/1password.png?url';
import applePasswords from './icons/apple-passwords.png?url';
import bitwarden from './icons/bitwarden.png?url';
import dashlane from './icons/dashlane.png?url';
import lastpass from './icons/lastpass.png?url';
import nordpass from './icons/nordpass.png?url';
import protonPass from './icons/proton-pass.png?url';
import type {Provider, ProviderId} from './passwords.ts';

const ICONS: Record<ProviderId, string> = {'1password': onePassword, 'apple-passwords': applePasswords, bitwarden, dashlane, lastpass, nordpass, 'proton-pass': protonPass};

/** `size`: the tile's size; the picture round it is 1024/824 of that. */
export function ManagerMark({provider, size}: {provider: Provider; size: number}) {
  const drawn = Math.round((size * 1024) / 824);
  return <img className="pwm-mark" src={ICONS[provider.id]} width={drawn} height={drawn} style={{margin: (size - drawn) / 2}} alt="" />;
}
