/** Where the Veryfront API is and how to authenticate to it. */
export interface ApiConnection {
  /** API origin, for example `https://api.veryfront.com`. */
  apiUrl: string;
  /** The credential, or a function that returns the current one for each request. */
  authToken: string | (() => string);
}

/**
 * Turn the public connection options into the ones the transports take. Also reads
 * `baseUrl` and `getToken`, the names used before 0.1.1296, which deployed projects still pass.
 */
export function readApiConnection(
  options: ApiConnection,
): { baseUrl: string; getToken: () => string } {
  const legacy = options as Partial<{ baseUrl: string; getToken: () => string }>;
  const authToken = options.authToken ?? legacy.getToken;
  return {
    baseUrl: options.apiUrl ?? legacy.baseUrl,
    getToken: typeof authToken === "string" ? () => authToken : authToken,
  };
}
