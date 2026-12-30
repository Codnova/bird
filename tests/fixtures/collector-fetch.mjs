// Offline subprocess fixture. Refuse unexpected headers or cookie delivery.
globalThis.fetch = async (_url, options) => {
  const headers = new Headers(options.headers);
  if (
    ['AUTH_TOKEN', 'CT0', 'TWITTER_AUTH_TOKEN', 'TWITTER_CT0'].some((key) => key in process.env) ||
    [...process.argv, ...process.execArgv].some((arg) => arg.includes('fixture-secret')) ||
    headers.get('cookie') !== 'auth_token=fixture-secret-one; ct0=fixture-secret-two' ||
    headers.get('x-csrf-token') !== 'fixture-secret-two'
  ) {
    process.exit(42);
  }
  return Response.json({ users: [{ user_id: '1234567890123456789', screen_name: 'fixture', is_auth_valid: true }] });
};
