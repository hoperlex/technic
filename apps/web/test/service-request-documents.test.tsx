import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import type { ServiceRequestDto } from '@technic/contracts';
import { mockHttp } from './http';
import { renderWithUser } from './render';
import {
  SERVICE_COUNTERPARTY,
  serviceOperator,
  serviceRequest,
  serviceRequestFile,
} from './factories/service';
import { ServiceRequestDocuments } from '../src/pages/service/ServiceRequestDocuments';

/**
 * The documents tab of a request: the lock on the file an estimate was presented with, and the file
 * under quarantine (ADR 0257, section 3; plan `docs/office-equipment-on-site-and-invoice-estimate-plan.md`,
 * Р5, Р6).
 *
 * These cases outlived the estimate circle they were written for: the portal no longer composes an
 * estimate, but requests of the old circle keep their basis invoice and their quarantined files, and
 * the tab is the only screen that shows them. Each check stands in a pair with an ordinary file of
 * the same request — a check of absence is green on a screen that shows nothing to anybody.
 */

/** «Ведение» may attach and take off the files of a request in work, so the removal button is his to see. */
const COORDINATOR = serviceOperator();

/** A contractor's request that once presented its work by an invoice (the file below is the basis). */
function withFiles(files: ServiceRequestDto['files']): ServiceRequestDto {
  return serviceRequest({
    status: 'in_work',
    service: { ...SERVICE_COUNTERPARTY },
    inCustomerScope: true,
    files,
  });
}

function renderDocuments(request: ServiceRequestDto): void {
  mockHttp({});
  renderWithUser(<ServiceRequestDocuments request={request} />, { user: COORDINATOR });
}

/** The removal buttons of the tab: as many as files the portal offers to take off. */
const removeButtons = () => screen.queryAllByRole('button', { name: 'Удалить' });

describe('вкладка документов: основание не снимается, карантин не показывает имени', () => {
  it('у счёта-основания кнопки снятия нет, а причина названа', async () => {
    renderDocuments(withFiles([serviceRequestFile('invoice', { purpose: 'estimate_basis' })]));

    await screen.findByText('Счёт');
    // The server refuses on such a file always: a button would lead to one refusal.
    expect(removeButtons()).toHaveLength(0);
    expect(screen.getByText(/из заявки он не снимается никогда/)).toBeDefined();
    // The file itself stays readable: what is hidden is the promise to remove it.
    expect(screen.getByText('invoice.pdf')).toBeDefined();
  });

  it('подпись под основанием говорит то же, что сервер: заменить счёт нечем', async () => {
    renderDocuments(withFiles([serviceRequestFile('invoice', { purpose: 'estimate_basis' })]));

    await screen.findByText('Счёт');
    // The server answers a removal of the basis with «Объём работ в портале больше не составляют,
    // поэтому заменить счёт нечем» (ADR 0257): the caption says the same and names the one exit
    // that remains, the quarantine by an appeal to the service.
    expect(screen.getByText(/Объём работ в портале больше не составляют/)).toBeDefined();
    expect(screen.getByText(/заменить счёт нечем/)).toBeDefined();
    expect(screen.getByText(/закрывают от доступа по обращению в службу/)).toBeDefined();
    // The retired door must not be advertised: a new presentation answers 422 now.
    expect(screen.queryByText(/предъявите объём работ заново/)).toBeNull();
    expect(screen.queryByText(/недействующим/)).toBeNull();
  });

  it('обычный счёт той же заявки снимается как прежде', async () => {
    renderDocuments(withFiles([serviceRequestFile('invoice')]));

    await screen.findByText('Счёт');
    expect(removeButtons()).toHaveLength(1);
    expect(screen.queryByText(/из заявки он не снимается никогда/)).toBeNull();
  });

  it('карантинное вложение показывает состояние вместо имени и ссылки', async () => {
    renderDocuments(
      withFiles([
        // The name of a quarantined file is EMPTY — that is how the server sends it
        // (`fileNameView`) — and the portal must read it as a state, not as «no name».
        serviceRequestFile('act', { filename: '', quarantined: true }),
      ]),
    );

    expect(await screen.findByText(/Документ закрыт по обращению/)).toBeDefined();
    // No link at all: it would have no text to press.
    expect(document.querySelectorAll('.ant-typography a')).toHaveLength(0);
    // The row stays: «the proof is hidden» and «there was no proof» are different facts.
    expect(screen.getByText('Акт')).toBeDefined();
  });

  it('обычный акт показывает имя ссылкой — поведение не изменилось', async () => {
    renderDocuments(withFiles([serviceRequestFile('act')]));

    expect(await screen.findByText('act.pdf')).toBeDefined();
    expect(screen.queryByText(/Документ закрыт по обращению/)).toBeNull();
  });
});
