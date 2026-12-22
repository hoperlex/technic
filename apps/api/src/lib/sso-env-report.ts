import { ssoEnvIssues, type SsoEnvIssue, type SsoEnvProblem } from './sso-env';

/** The text of the deploy preflight `scripts/sso-config-check.ts`; a module of its own so that tests can import it without running the script. */
export const SSO_CONFIG_PASS_MARKER = 'sso-config pass';
export const SSO_CONFIG_REFUSED_MARKER = 'sso-config refused';
const EXIT_REFUSED = 3;

const PROBLEM_TEXT: Record<SsoEnvProblem, string> = {
  missing: 'не задана',
  not_url: 'не абсолютный адрес',
  not_https: 'в production нужен https://',
  origin: 'адрес не на PUBLIC_ORIGIN',
  key: 'не 32 байта в base64 (openssl rand -base64 32)',
  placeholder: 'остался placeholder CHANGE_ME',
  invalid: 'недопустимое значение (целое число секунд больше нуля; в OIDC_SCOPES нужен openid)',
};

const GROUP_TEXT: Record<SsoEnvIssue['group'], string> = {
  'sign-in': 'вход через su10',
  sync: 'сверка группы доступа',
};

export function ssoConfigReport(env: NodeJS.ProcessEnv): { lines: string[]; exitCode: number } {
  const isProd = env.NODE_ENV === 'production';
  const issues = ssoEnvIssues(env, { publicOrigin: (env.PUBLIC_ORIGIN ?? '').trim(), isProd });
  if (issues.length === 0) {
    const on = [
      ['OIDC_CLIENT_ID', 'вход через su10'],
      ['KC_ADMIN_API', 'сверка группы доступа'],
    ].filter(([name]) => (env[name as string] ?? '').trim());
    const text =
      on.length > 0 ? `включено: ${on.map(([, label]) => label).join(', ')}` : 'su10 выключен';
    return { lines: [`su10: форма настроек верна (${text})`, SSO_CONFIG_PASS_MARKER], exitCode: 0 };
  }
  const lines = ['su10: настройки не пройдут проверку старта API:'];
  for (const issue of issues) {
    lines.push(`  ${issue.name} (${GROUP_TEXT[issue.group]}): ${PROBLEM_TEXT[issue.problem]}`);
  }
  lines.push(
    'Каждая группа включается целиком или не включается вовсе; значения здесь не печатаются.',
  );
  lines.push(SSO_CONFIG_REFUSED_MARKER);
  return { lines, exitCode: EXIT_REFUSED };
}
