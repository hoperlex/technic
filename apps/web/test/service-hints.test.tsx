import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import {
  type AuthUser,
  canCoordinateServiceRequests,
  MODULE_GRANTS,
  OFFICE_EQUIPMENT_EXECUTOR_GRANT,
} from '@technic/contracts';
import { ServiceHint } from '@entities/service-request';
import { mockHttp } from './http';
import { renderWithUser } from './render';
import {
  SERVICE_COUNTERPARTY,
  serviceCustomer,
  serviceExecutor,
  serviceOperator,
  serviceRequest,
  serviceRequestFile,
} from './factories/service';
import { useAuth } from '@entities/session';
import { ServiceRequestDocuments } from '../src/pages/service/ServiceRequestDocuments';
import { ServiceRequestSubjectName } from '../src/pages/service/ServiceRequestSubjectName';

/**
 * Тише подсказки: одно правило на все плашки модуля (план
 * `docs/office-equipment-card-and-list-cleanup-plan.md`, Р11, Р12; просьба заказчика 08.09.2026,
 * п. 3).
 *
 * Правило одно, а мест одиннадцать, поэтому проверяется оно в двух срезах.
 *
 * ПЕРВЫЙ — МАТРИЦА: четыре аудитории модуля против трёх уровней подсказки. Она закрепляет и ответ
 * предиката контрактов на каждой учётке (`canCoordinateServiceRequests`), и поведение компонента.
 * Порознь эти две половины зелены и бессмысленны: компонент, которому всегда передают `true`,
 * ведёт себя безупречно и показывает всё всем.
 *
 * ВТОРОЙ — ПРОВОДКА: настоящий экран, где признак считает вызывающий. Он и есть предмет Н14 —
 * `ServiceHint` живёт в `entities` и прав не спрашивает, поэтому единственный способ ошибиться —
 * передать сюда не то булево. Экран с предупреждением («Ожидаются документы» на вкладке документов)
 * снят вместе с закрывающими бумагами (ADR 0257, раздел 3) и вместе с собственным случаем:
 * остался случай пояснения, которое обязано ИСЧЕЗНУТЬ, и случай «баннера нет ни у кого».
 */

/** Заявитель: штаб своей площадки без единой надстройки — заявки заводит, решений не принимает. */
const REQUESTER = serviceCustomer();

/**
 * Внутренний исполнитель — набор `office_equipment_executor` И БОЛЬШЕ НИЧЕГО.
 *
 * Собран здесь, а не взят готовой фикстурой: `serviceInHouseExecutor` описывает профиль
 * «Системный администратор» целиком, то есть вместе с надстройкой ИТ-службы, а у той
 * `serviceRequests.assign` есть — она координатор. Проверяй мы им «исполнитель подсказок не
 * видит», сценарий отвечал бы про другого человека и был бы зелен по ошибке.
 */
const IN_HOUSE: AuthUser = serviceCustomer({
  id: 'user-executor',
  grantCodes: [OFFICE_EQUIPMENT_EXECUTOR_GRANT],
  grantPermissions: [...MODULE_GRANTS.office_equipment_executor.permissions],
});

/** Оператор сервисной компании: свой коридор даёт тип контрагента, `assign` в нём нет (Р11). */
const SERVICE_SIDE = serviceExecutor();

/** Тот, кто ведёт заявки: держатель `serviceRequests.assign` — ему всё остаётся как было. */
const COORDINATOR = serviceOperator();

/** Плашки antd на экране: у них есть и заголовок, и описание, у свёрнутой строки — только текст. */
const alerts = (): Element[] => [...document.querySelectorAll('.ant-alert')];

/**
 * Все три уровня разом — так же, как их зовут настоящие окна: признак считает вызывающий по
 * `useAuth`, а компонент получает готовое булево.
 */
function Hints() {
  const { user } = useAuth();
  const coordinator = canCoordinateServiceRequests(user);
  return (
    <>
      <ServiceHint
        coordinator={coordinator}
        level="info"
        title="ПОЯСНЕНИЕ"
        description="ПОДРОБНОСТИ"
      />
      <ServiceHint
        coordinator={coordinator}
        level="success"
        title="ПОЗДРАВЛЕНИЕ"
        description="ПОДРОБНОСТИ"
      />
      <ServiceHint
        coordinator={coordinator}
        level="warning"
        title="ПРЕДУПРЕЖДЕНИЕ"
        description="ПОДРОБНОСТИ"
      />
    </>
  );
}

describe('матрица подсказок: кто что видит (Р11)', () => {
  it.each([
    ['заявитель', REQUESTER],
    ['внутренний исполнитель', IN_HOUSE],
    ['оператор сервисной компании', SERVICE_SIDE],
  ] as const)('%s: пояснений нет вовсе, предупреждение — одной строкой', (_name, user) => {
    // Половина утверждения — про предикат: сместись он, и вся подача поехала бы вместе с ним.
    expect(canCoordinateServiceRequests(user)).toBe(false);

    renderWithUser(<Hints />, { user });

    expect(screen.queryByText('ПОЯСНЕНИЕ')).toBeNull();
    expect(screen.queryByText('ПОЗДРАВЛЕНИЕ')).toBeNull();
    // Причина блокировки не исчезает — иначе человек упёрся бы в погашенную кнопку без единого
    // слова на экране.
    expect(screen.getByText('ПРЕДУПРЕЖДЕНИЕ')).toBeDefined();
    // И сворачивается она целиком: ни плашки, ни развёрнутого описания правила.
    expect(alerts()).toHaveLength(0);
    expect(screen.queryByText('ПОДРОБНОСТИ')).toBeNull();
  });

  it('тому, кто ведёт заявки, всё остаётся как сейчас', () => {
    expect(canCoordinateServiceRequests(COORDINATOR)).toBe(true);

    renderWithUser(<Hints />, { user: COORDINATOR });

    expect(alerts()).toHaveLength(3);
    expect(screen.getByText('ПОЯСНЕНИЕ')).toBeDefined();
    expect(screen.getByText('ПОЗДРАВЛЕНИЕ')).toBeDefined();
    expect(screen.getByText('ПРЕДУПРЕЖДЕНИЕ')).toBeDefined();
    // Текст не урезан: описание правила — то, ради чего разбирающий чужую очередь плашку и читает.
    expect(screen.getAllByText('ПОДРОБНОСТИ')).toHaveLength(3);
  });
});

// ── Проводка признака на настоящих экранах ─────────────────────────────────

/** Работы решены, к заявке подшито одно обычное вложение: вкладка документов не требует большего. */
const AWAITING = serviceRequest({
  status: 'done',
  service: { ...SERVICE_COUNTERPARTY },
  files: [serviceRequestFile('attachment')],
});

/** Сообщение о технике на проверке: info карточки, видимый в том числе заявителю. */
const ON_CHECK = serviceRequest({
  equipment: null,
  equipmentCandidate: {
    id: 'oec-1',
    status: 'pending',
    declaredModel: 'Kyocera M3145',
    serialNumber: '',
    inventoryNumber: '0012345',
    decisionReason: '',
  },
});

describe('признак координатора считает вызывающий (Н14)', () => {
  it('вкладка документов не несёт баннера о недостающей бумаге ни у кого (ADR 0257)', () => {
    for (const user of [IN_HOUSE, SERVICE_SIDE, COORDINATOR]) {
      mockHttp({});
      const { unmount } = renderWithUser(<ServiceRequestDocuments request={AWAITING} />, { user });

      // The request is done, the paper is attached as an ordinary attachment, and nobody is asked
      // for a closing document: no strip, no plate, no word about the queue that is gone.
      expect(alerts()).toHaveLength(0);
      expect(screen.queryByText(/Нужен один из документов/)).toBeNull();
      expect(screen.queryByText(/Ожидаются документы/)).toBeNull();
      unmount();
    }
  });

  it('загрузка документа — тому, у кого есть право на файлы заявки; у подрядчика её нет (ADR 0257)', () => {
    // «Ведение» attaches a mailed act or invoice; the contractor lost the right (section 2,
    // decision 6) and sees the list without the upload zone. The portal keeps no check of its own:
    // the zone follows the right the server asks, so the two cannot part.
    mockHttp({});
    const { unmount } = renderWithUser(<ServiceRequestDocuments request={AWAITING} />, {
      user: COORDINATOR,
    });
    expect(document.querySelector('input[type="file"]')).not.toBeNull();
    unmount();

    renderWithUser(<ServiceRequestDocuments request={AWAITING} />, { user: SERVICE_SIDE });
    expect(document.querySelector('input[type="file"]')).toBeNull();
    // The list itself is still his to read.
    expect(screen.getByText('Вложение')).toBeDefined();
  });

  it('«аппарат на проверке» заявителю не показывается, а ведению показывается', () => {
    renderWithUser(<ServiceRequestSubjectName request={ON_CHECK} />, { user: REQUESTER });
    // Сам предмет назван по-прежнему: убирается пояснение о ходе проверки, а не данные заявки.
    expect(screen.getAllByText(/Kyocera M3145/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/На проверке/)).toBeNull();
    expect(alerts()).toHaveLength(0);

    renderWithUser(<ServiceRequestSubjectName request={ON_CHECK} />, { user: COORDINATOR });
    expect(screen.getByText(/На проверке/)).toBeDefined();
  });
});
