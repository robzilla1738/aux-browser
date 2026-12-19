// `AuthorizationError` (tools.md, the bound names): a service call refused for its credentials, 401 or 403. The tRPC
// layer answers it as UNAUTHORIZED or FORBIDDEN.
export class AuthorizationError extends Error {
  readonly status: 401 | 403;

  constructor(message = 'Sign in to continue.', status: 401 | 403 = 401, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AuthorizationError';
    this.status = status;
  }
}
