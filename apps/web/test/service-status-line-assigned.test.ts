import { describe, expect, it } from 'vitest';
import { serviceStatusLine } from '@entities/service-request';
import { permissionChecks } from '@entities/session';
import { serviceOperator, serviceRequest, SERVICE_COUNTERPARTY } from './factories/service';

/**
 * The step line of the operator on a `new` request: the operator is waited for both when nobody is
 * assigned and when a contractor is, and the two states call for different steps. The side alone
 * cannot tell them apart, so the call site passes the executors fact of the card
 * (`serviceHasExecutors` over `service` and `executors`) — this pins that the call site does it.
 */
describe('подпись шага у «Новой» зависит от исполнителей, а не только от стороны', () => {
  const operator = serviceOperator();
  const { can } = permissionChecks(operator);

  it('«Новая» без исполнителей: оператор распределяет', () => {
    const line = serviceStatusLine(serviceRequest({ status: 'new' }), operator, can);
    expect(line).toEqual({ text: 'Вам: назначить исполнителей', mine: true });
  });

  it('«Новая» с подрядчиком: оператору — принять в работу, а не назначать заново', () => {
    const line = serviceStatusLine(
      serviceRequest({ status: 'new', service: { ...SERVICE_COUNTERPARTY } }),
      operator,
      can,
    );
    expect(line).toEqual({ text: 'Вам: принять в работу', mine: true });
  });
});
