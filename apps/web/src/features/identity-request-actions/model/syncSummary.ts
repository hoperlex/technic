import type { IdentityRequestSyncResultDto } from '@technic/contracts';

/**
 * What a manual «Проверить доступы» says about the pass, in the words of the tab.
 *
 * `throttled` and `busy` are not failures and not news: the pass the administrator asked for was
 * covered by another one, whose result the list already shows. A silent button would read as a dead
 * one, so each says which case it is.
 */
export function syncSummary(result: IdentityRequestSyncResultDto): string {
  if (result.outcome === 'throttled') return 'Сверка только что выполнялась — показан её результат';
  if (result.outcome === 'busy')
    return 'Сверку сейчас выполняет другой экземпляр — обновите список позже';
  const parts = [
    result.created > 0 ? `новых заявок: ${result.created}` : '',
    result.linked > 0 ? `привязано по адресу: ${result.linked}` : '',
    result.withdrawn > 0 ? `снято заявок: ${result.withdrawn}` : '',
    result.revoked > 0 ? `отозван доступ: ${result.revoked}` : '',
    result.restored > 0 ? `доступ возвращён: ${result.restored}` : '',
    result.conflicts > 0 ? `конфликтов по адресу: ${result.conflicts}` : '',
  ].filter(Boolean);
  return parts.length > 0
    ? `Доступы проверены: ${parts.join(', ')}`
    : 'Доступы проверены, изменений нет';
}
