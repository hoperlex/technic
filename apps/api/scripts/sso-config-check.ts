// Deliberately NOT `src/config.ts`: it validates the whole environment on import, so one unrelated
// problem would throw before this script could explain the su10 one.
import { ssoConfigReport } from '../src/lib/sso-env-report';

/**
 * su10 configuration preflight — a gate of `deploy-auto` (ADR 0266, stage 3).
 *
 * WHAT IT ANSWERS. Will the API of THIS image start with the su10 variables that `prod.env` holds?
 * The API refuses to start on a half-set group, a malformed address, an encryption key that is not
 * 32 bytes, or a redirect URI outside `PUBLIC_ORIGIN` (`src/config.ts`), and left to the API that
 * refusal surfaces at the health check — after the dump, after the migrations, with the old
 * containers replaced. Asked here, before anything has changed, it is a refusal that names the
 * variables. It judges the SHAPE only: no network, no Keycloak, no database. That discovery works
 * is the runbook's separate step (a request from inside the container).
 *
 * WHERE IT RUNS. From `deploy-auto`, next to the client floor preflight, as the `migrate` service of
 * the CANDIDATE image: the same `env_file` as `technic-api`, and the check comes from the code that
 * is about to run.
 *
 * THE ANSWER NEVER CONTAINS A VALUE. It names variables and what is wrong with them. The values
 * include a client secret and an encryption key, and this output goes to a deploy log.
 *
 * ANSWER. The last stdout line is a marker — `sso-config pass` with exit code 0, or
 * `sso-config refused` with exit code 3 after the list of problems. `deploy-auto` takes only a
 * marker and its code together: `pnpm --filter` exits 0 in silence when the script is missing, so a
 * bare code 0 would pass blindly. Anything else (a crash, no marker) means the check did not run,
 * and `deploy-auto` refuses too.
 *
 * Usage:
 *   TAG=<sha> docker compose -f deploy/docker-compose.yml -p technic run --rm -T migrate \
 *     pnpm --silent --filter @technic/api check:sso-config
 */

const result = ssoConfigReport(process.env);
process.stdout.write(`${result.lines.join('\n')}\n`);
process.exitCode = result.exitCode;
