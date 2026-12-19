export function cloudOrigins(profile = process.env.AUX_CLOUD_PROFILE ?? 'production') {
  switch (profile) {
    case 'production':
      return {api: 'https://api.withaux.com', app: 'https://app.withaux.com', share: 'https://share.withaux.com'};
    case 'development':
      return {api: 'https://dev-cloud.withaux.com', app: 'https://dev-cloud.withaux.com', share: 'https://dev-cloud.withaux.com'};
    default:
      throw new Error(`Unknown Aux cloud profile: ${profile}`);
  }
}
