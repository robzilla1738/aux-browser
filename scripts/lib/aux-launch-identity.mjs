// Evaluated before any state or process exists. Selecting a startup mode grants nothing: the browser's native parent
// still authenticates the package and its sealed daemon policy before it admits the account's storage.

/** The package marker (Contents/Resources/aux/bundle.json) of an ordinary native-user Aux build, as scripts/mac/assemble.py
 * writes it. */
export function assertNativeUserAuxLaunchIdentity(bundle) {
  if (bundle?.version !== 1 || bundle.implementation !== 'aux' ||
      bundle.identityProfile !== 'aux-v1' || bundle.stateIdentityVersion !== 2 ||
      bundle.nativeStartupMode !== 'ordinary-user-v1') {
    throw Error('An ordinary native-user Aux build is required. Other startup generations are not supported.');
  }
  return {identityProfile: 'aux-v1', stateIdentityVersion: 2, service: 'aux-daemon'};
}
