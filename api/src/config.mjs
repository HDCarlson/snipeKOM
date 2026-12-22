// Runtime config. Locally it comes from .env; on Lambda secrets come from SSM Parameter Store.

let cached;

export async function getConfig() {
  if (cached) return cached;
  const env = process.env;
  let clientId = env.STRAVA_CLIENT_ID;
  let clientSecret = env.STRAVA_CLIENT_SECRET;
  let sessionSecret = env.SESSION_SECRET;
  let recapPassword = env.RECAP_PASSWORD || '';

  if (env.SSM_PREFIX) {
    const { SSMClient, GetParametersCommand } = await import('@aws-sdk/client-ssm');
    const names = ['strava-client-id', 'strava-client-secret', 'session-secret', 'recap-password'].map((n) => `${env.SSM_PREFIX}/${n}`);
    const out = await new SSMClient({}).send(new GetParametersCommand({ Names: names, WithDecryption: true }));
    const get = (n) => out.Parameters?.find((p) => p.Name === `${env.SSM_PREFIX}/${n}`)?.Value;
    clientId = get('strava-client-id');
    clientSecret = get('strava-client-secret');
    sessionSecret = get('session-secret');
    recapPassword = get('recap-password') ?? ''; // optional: no parameter = recap disabled
    if (!sessionSecret) throw new Error(`Missing SSM parameter ${env.SSM_PREFIX}/session-secret`);
  }
  if (!clientId || !clientSecret) throw new Error('Strava client ID/secret are not configured');
  if (!sessionSecret) {
    console.warn('SESSION_SECRET not set: using an insecure development secret');
    sessionSecret = 'dev-only-insecure-session-secret';
  }

  cached = {
    clientId,
    clientSecret,
    sessionSecret,
    recapPassword,
    apiBase: (env.STRAVA_API_BASE || 'https://www.strava.com/api/v3').replace(/\/$/, ''),
    oauthBase: (env.STRAVA_OAUTH_BASE || 'https://www.strava.com').replace(/\/$/, ''),
    revokePath: env.STRAVA_REVOKE_PATH || '/oauth/deauthorize',
    originVerify: env.ORIGIN_VERIFY || '',
    publicUrl: (env.PUBLIC_URL || '').replace(/\/$/, ''),
    secureCookies: env.SECURE_COOKIES !== 'false',
    stepBudget: Number(env.STEP_BUDGET || 12),
    idleMs: Number(env.IDLE_MINUTES || 15) * 60_000,
    closeGraceMs: Number(env.CLOSE_GRACE_SECONDS || 60) * 1000,
  };
  return cached;
}

export function setConfigForTests(cfg) {
  cached = cfg;
}
