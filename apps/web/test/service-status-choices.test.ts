import { describe, expect, it } from 'vitest';
import {
  ACCESS_PROFILES,
  accessProfileLabel,
  allowedServiceStatusTransitions,
  can,
  canResolveServiceRequest,
  permissionsFor,
  SERVICE_REQUEST_STATUSES,
  serviceResumeTarget,
  type AuthUser,
  type ServiceRequestDto,
  type ServiceRequestStatus,
} from '@technic/contracts';
import { authUser } from './factories/auth';
import {
  assignedServiceRequest,
  estimatePendingServiceRequest,
  heldServiceRequest,
  serviceCustomer,
  serviceExecutor,
  serviceInHouseExecutor,
  serviceOperator,
  serviceRequest,
  serviceRequestFile,
} from './factories/service';
import { permissionChecks } from '@entities/session';
import { serviceRequestMenuItems } from '../src/pages/service/serviceRequestMenu';
import {
  serviceStatusChoices,
  type ServiceMenuItem,
} from '../src/pages/service/serviceStatusChoices';
import {
  serviceActionRow,
  serviceExecutorAssignment,
} from '../src/pages/service/serviceRequestRow';
import type { ServiceRequestModals } from '../src/pages/service/serviceRequestModals';

/**
 * Караул соответствия для входа «тег статуса → список переходов» (ADR 0161).
 *
 * Проверяется то, что расходится МОЛЧА. Список переходов — проекция набора действий: пункт сам
 * говорит, куда ведёт (`toStatus`). Забыть это поле у новой дуги можно, и портал тогда просто не
 * покажет ход — ошибки не будет ни в типах, ни на экране. Поставить его лишним тоже можно — и
 * тогда пункт поведёт в 403. Оба случая ловятся здесь, а не глазами на пилоте.
 */

/** Набор окон, который ничего не открывает: перечень пунктов от их устройства не зависит. */
const MODALS: ServiceRequestModals = {
  assign: () => {},
  resolve: () => {},
  complete: () => {},
  issue: () => {},
  accept: () => {},
  cancel: () => {},
  hold: () => {},
  urgency: () => {},
  chat: () => {},
  moveEquipment: () => {},
  ask: () => {},
  close: () => {},
  pending: false,
  node: null,
};

const RUN = { start: () => {}, rollbackStart: () => {}, notify: () => {} };

function itemsFor(request: ServiceRequestDto, user: AuthUser | null): ServiceMenuItem[] {
  return serviceRequestMenuItems(request, {
    user,
    can: permissionChecks(user).can,
    modals: MODALS,
    run: RUN,
  });
}

/** Подписи переходов — то, что человек читает в меню и в шите. */
function labelsFor(request: ServiceRequestDto, user: AuthUser | null): string[] {
  return serviceStatusChoices(itemsFor(request, user), request).map((item) => item.label);
}

/** Учётка по поставочному субъекту: перебором профилей проверяется вся матрица, а не три роли. */
function userOf(index: number): AuthUser {
  const subject = ACCESS_PROFILES[index]!;
  return authUser({
    role: subject.role,
    counterpartyType: subject.counterpartyType ?? null,
    // Идентификатор контрагента — тот же, что у заявки фикстуры: без него оператор подрядчика не
    // исполнитель ни на одной строке (Р8 аудита исполнителей), и половина перебора молчала бы.
    counterpartyId: subject.counterpartyType ? 'cp-1' : null,
    addons: subject.addons ? [...subject.addons] : [],
    grantCodes: subject.addons ? [...subject.addons] : [],
    permissions: [...permissionsFor(subject)],
  });
}

/** Составы заявки, на которых состояние цикла различается (Р2 плана упрощения). */
function requestsIn(status: ServiceRequestStatus): ServiceRequestDto[] {
  if (status === 'on_hold') return [heldServiceRequest('in_work'), heldServiceRequest('new')];
  return [
    serviceRequest({ status }),
    assignedServiceRequest({ status }),
    assignedServiceRequest({ status, files: [serviceRequestFile('act')] }),
    estimatePendingServiceRequest({ status, service: { id: 'cp-1', name: 'КопиЛайт' } }),
  ];
}

describe('портал не предлагает того, чего сервер не пустит (ADR 0161, решение 1)', () => {
  it('каждый пункт списка переходов лежит в коридоре контрактов', () => {
    for (let i = 0; i < ACCESS_PROFILES.length; i += 1) {
      const user = userOf(i);
      const who = accessProfileLabel(ACCESS_PROFILES[i]!);
      for (const status of SERVICE_REQUEST_STATUSES) {
        for (const request of requestsIn(status)) {
          const assignment = serviceExecutorAssignment(request, user);
          const corridor = allowedServiceStatusTransitions(
            request.status,
            user,
            assignment,
            undefined,
            serviceActionRow(request),
          );
          const resume = serviceResumeTarget(request);
          for (const item of itemsFor(request, user)) {
            const to = item.key === 'resume' ? resume : item.toStatus;
            if (!to) continue;
            // «Решена» by hand is not an arc of the corridor (ADR 0257): its own predicate is the
            // question, the same one the door asks.
            if (item.key === 'resolve') {
              expect(canResolveServiceRequest(user, request), `${who}: «${item.label}»`).toBe(true);
              continue;
            }
            expect(
              corridor.includes(to) || to === resume,
              `${who}: «${request.status}» → «${to}» пунктом «${item.label}»`,
            ).toBe(true);
          }
        }
      }
    }
  });

  it('мёртвые статусы ходов не предлагают никому', () => {
    for (const status of ['it_approved', 'assigned', 'diagnostics', 'estimate_review'] as const) {
      for (let i = 0; i < ACCESS_PROFILES.length; i += 1) {
        expect(labelsFor(serviceRequest({ status }), userOf(i)), status).toEqual([]);
      }
    }
  });

  it('архивной заявке ходов нет ни у кого, включая администратора', () => {
    const archived = assignedServiceRequest({ deletedAt: '2026-09-01T10:00:00.000Z' });
    expect(labelsFor(archived, authUser({ role: 'admin' }))).toEqual([]);
  });
});

/**
 * Ключи пунктов, которые ДВИГАЮТ статус. Перечень нужен ровно затем, чтобы забытый `toStatus`
 * падал тестом, а не молчал: без поля пункт просто исчезает из списка переходов — ни типы, ни
 * экран об этом не сообщают (ADR 0161, решение 1).
 *
 * Перечень закрытый и живёт здесь, а не в коде: в коде он был бы второй картой правил. Новый ход,
 * заведённый мимо него, ловится соседним тестом — «пункты покрывают весь коридор».
 */
const TRANSITION_KEYS = [
  'start',
  'resolve',
  'complete',
  'accept',
  'rework',
  'rollback-start',
  'rollback-accept',
  'rollback-resolved',
  'reopen-request',
  'hold',
  'resume',
  'cancel',
] as const;

describe('полнота вверх: коридор не остаётся без пункта (ADR 0161, решение 1)', () => {
  it('каждый ход несёт свой целевой статус', () => {
    for (let i = 0; i < ACCESS_PROFILES.length; i += 1) {
      const user = userOf(i);
      const who = accessProfileLabel(ACCESS_PROFILES[i]!);
      for (const status of SERVICE_REQUEST_STATUSES) {
        for (const request of requestsIn(status)) {
          for (const item of itemsFor(request, user)) {
            if (!TRANSITION_KEYS.includes(item.key as (typeof TRANSITION_KEYS)[number])) continue;
            // У возврата из заморозки цель динамическая и живёт в самой заявке (Р104).
            const to = item.key === 'resume' ? serviceResumeTarget(request) : item.toStatus;
            expect(
              to,
              `${who}: пункт «${item.label}» в «${status}» без целевого статуса`,
            ).toBeTruthy();
          }
        }
      }
    }
  });

  /**
   * На РАСПРЕДЕЛЁННОЙ заявке множества совпадают полностью: предикаты действий сужают коридор
   * только там, где заявкой ещё никто не занят.
   *
   * Законных расхождений два, и оба закреплены отдельными случаями ниже.
   *
   * Первое — нераспределённая заявка: ветка права на объём работ открывает администратору дугу
   * `new → in_work`, а пункта «Принять в работу» нет, потому что `canStartServiceWork` требует
   * исполнителей, — и сервер отвечает тем же отказом. Поэтому сравнение идёт по заявке с
   * исполнителями.
   *
   * Второе — дуга `in_work → new` у субъекта с `assign` без `serviceRequests.status`: в коридор её
   * отдаёт таблица распределения, а пункт возврата уходит в ручку статуса. Оно вычитается прямо в
   * сравнении, рядом с причиной.
   *
   * Возврат из заморозки в сравнении не участвует: его цель коридором не выражается вовсе.
   */
  it('на распределённой заявке пункты покрывают коридор целиком', () => {
    for (let i = 0; i < ACCESS_PROFILES.length; i += 1) {
      const user = userOf(i);
      const who = accessProfileLabel(ACCESS_PROFILES[i]!);
      for (const status of SERVICE_REQUEST_STATUSES) {
        const request =
          status === 'on_hold'
            ? heldServiceRequest('in_work', {
                executors: [
                  {
                    userId: 'user-9',
                    name: 'Сисадминов С. С.',
                    assignedAt: '2026-08-05T10:00:00.000Z',
                  },
                ],
                service: { id: 'cp-1', name: 'КопиЛайт' },
              })
            : assignedServiceRequest({ status, files: [serviceRequestFile('act')] });
        const assignment = serviceExecutorAssignment(request, user);
        /*
         * ВТОРОЕ ЗАКОННОЕ РАСХОЖДЕНИЕ, и оно закреплено случаем ниже. Дугу `in_work → new` отдаёт
         * коридору `SERVICE_ASSIGNER_TRANSITIONS`, то есть право `serviceRequests.assign`, а
         * единственный её пункт — «Вернуть в «Новую»» — уходит в `PATCH /:id/status`. У субъекта с
         * `assign` без `serviceRequests.status` — до ADR 0256 это был профиль «Системный
         * администратор», теперь только набор, собранный руками, — пункта поэтому нет, и это не
         * забытый `toStatus`: сервер отвечал такому субъекту 403 «Недостаточно прав для смены
         * статуса», пока пункт рисовался (проверено прямым опросом).
         *
         * Переназначение в этом расхождении больше не участвует: статуса оно не меняет (ADR 0187) и
         * `toStatus` у своего пункта не несёт вовсе.
         */
        const rollbackClosed = request.status === 'in_work' && !can(user, 'serviceRequests.status');
        // The executors row is passed as the portal's menu passes it: a request with executors does
        // not roll back from «Решена» to «Новая» (ADR 0257, decision 4), and the corridor says so.
        const corridor = [
          ...allowedServiceStatusTransitions(
            request.status,
            user,
            assignment,
            undefined,
            serviceActionRow(request),
          ),
        ]
          .filter((to) => !(rollbackClosed && to === 'new'))
          .sort()
          .join(', ');
        const covered = [
          ...new Set(
            itemsFor(request, user)
              // «Решена» by hand has no arc in the corridor, and the return from a hold has none
              // expressible in a table.
              .filter((item) => item.key !== 'resume' && item.key !== 'resolve')
              .map((item) => item.toStatus)
              .filter((to): to is ServiceRequestStatus => !!to),
          ),
        ]
          .sort()
          .join(', ');
        expect(covered, `${who}, «${status}»`).toBe(corridor);
      }
    }
  });

  it('у нераспределённой «Новой» ход исполнителя закрыт — и это не пропущенный пункт', () => {
    const admin = authUser({ role: 'admin' });
    const plain = serviceRequest({ status: 'new' });
    // Коридор дугу отдаёт (ветка права на объём работ)…
    expect(
      allowedServiceStatusTransitions('new', admin, serviceExecutorAssignment(plain, admin)),
    ).toContain('in_work');
    // …а пункта нет: заявка никому не назначена, и сервер откажет так же.
    expect(labelsFor(plain, admin)).not.toContain('«В работе» · принять в работу');
  });

  it('у профиля ИТ дуги «В работе» → «Новая» нет вовсе: ни в коридоре, ни пунктом (ADR 0256)', () => {
    const sysadmin = serviceInHouseExecutor();
    const request = assignedServiceRequest({ status: 'in_work' });

    // The IT profile lost `serviceRequests.assign`, the only right that gave it this arc, and the
    // set never held `status`. Neither the corridor nor the menu may offer a return to «Новая».
    expect(can(sysadmin, 'serviceRequests.assign')).toBe(false);
    expect(can(sysadmin, 'serviceRequests.status')).toBe(false);
    const corridor = allowedServiceStatusTransitions(
      'in_work',
      sysadmin,
      serviceExecutorAssignment(request, sysadmin),
    );
    expect(corridor).not.toContain('new');
    // Anchor: the executor's own moves are still there, so the corridor is not empty by accident.
    expect(corridor).toContain('done');
    const keys = itemsFor(request, sysadmin).map((item) => item.key);
    expect(keys).not.toContain('rollback-start');
    // Distribution is gone too: no «Изменить исполнителей» for IT.
    expect(keys).not.toContain('assign');
    // «Ведение» holds `assign` and `status`, and the rollback item stays: the rule is about the
    // right, not the profile.
    expect(itemsFor(request, serviceOperator()).map((item) => item.key)).toContain(
      'rollback-start',
    );
  });

  it('субъект с `assign` без права статуса: коридор дугу отдаёт, пункта возврата нет', () => {
    // Hand-built, as no shipped profile holds `assign` without `status` since ADR 0256 — but the
    // corridor table (`SERVICE_ASSIGNER_TRANSITIONS`) and the status door are two places, and a set
    // assembled by hand can still meet in the gap: the item would lead to a 403.
    const base = serviceInHouseExecutor();
    const assigner = serviceInHouseExecutor({
      grantPermissions: [...(base.grantPermissions ?? []), 'serviceRequests.assign'],
    });
    const request = assignedServiceRequest({ status: 'in_work' });

    expect(can(assigner, 'serviceRequests.assign')).toBe(true);
    expect(can(assigner, 'serviceRequests.status')).toBe(false);
    // The corridor gives the arc — the right to distribute opens it, though only the manual
    // rollback walks it…
    expect(
      allowedServiceStatusTransitions(
        'in_work',
        assigner,
        serviceExecutorAssignment(request, assigner),
      ),
    ).toContain('new');
    // …and the rollback item is absent: it goes to `PATCH /:id/status`, which this set lacks.
    const keys = itemsFor(request, assigner).map((item) => item.key);
    expect(keys).not.toContain('rollback-start');
    // The lawful way to change the executors stays, with its own item and its own door.
    expect(keys).toContain('assign');
  });

  it('у отложенной всегда есть возврат — с целью из самой заявки', () => {
    for (const from of ['new', 'in_work', 'done'] as const) {
      const held = heldServiceRequest(from);
      expect(labelsFor(held, serviceOperator()), from).toContain(
        `«${{ new: 'Новая', in_work: 'В работе', done: 'Решена' }[from]}» · возобновить`,
      );
    }
  });
});

describe('кому вход виден (ADR 0161, решение 4)', () => {
  it('заявителю — ни одного перехода ни в одном статусе', () => {
    const customer = serviceCustomer();
    for (const status of SERVICE_REQUEST_STATUSES) {
      for (const request of requestsIn(status)) {
        expect(labelsFor(request, customer), status).toEqual([]);
      }
    }
  });

  it('назначенный исполнитель принимает заявку в работу, а нераспределённую — нет', () => {
    expect(labelsFor(assignedServiceRequest(), serviceExecutor())).toEqual([
      '«В работе» · принять в работу',
    ]);
    expect(labelsFor(serviceRequest({ status: 'new' }), serviceExecutor())).toEqual([]);
  });

  it('поимённый исполнитель ходит по назначению, а не по праву', () => {
    const named = serviceInHouseExecutor();
    expect(labelsFor(assignedServiceRequest(), named)).toContain('«В работе» · принять в работу');
    expect(labelsFor(serviceRequest({ status: 'new' }), named)).not.toContain(
      '«В работе» · принять в работу',
    );
  });

  it('оператор ведения принимает назначенную в работу и решает её, но работы за исполнителя не закрывает', () => {
    expect(labelsFor(assignedServiceRequest(), serviceOperator())).toEqual([
      '«В работе» · принять в работу',
      '«Решена» · решить заявку',
      '«Отложена» · отложить',
      '«Отменена» · отменить заявку',
    ]);
    // In work the operator still has no «Закрыть работы»: that is the executor's step with a date.
    expect(
      labelsFor(assignedServiceRequest({ status: 'in_work' }), serviceOperator()),
    ).not.toContain('«Решена» · закрыть работы');
  });

  it('нераспределённую «Новую» оператор не принимает в работу, но решает', () => {
    const labels = labelsFor(serviceRequest({ status: 'new' }), serviceOperator());
    expect(labels).not.toContain('«В работе» · принять в работу');
    expect(labels).toContain('«Решена» · решить заявку');
  });
});

describe('«Решена» по кнопке «Ведения» (ADR 0257, решения 2 и 6)', () => {
  const admin = () => authUser({ role: 'admin' });

  it('из трёх открытых статусов — «Ведению» и администратору', () => {
    for (const user of [serviceOperator(), admin()]) {
      for (const status of ['new', 'in_work'] as const) {
        expect(labelsFor(assignedServiceRequest({ status }), user), status).toContain(
          '«Решена» · решить заявку',
        );
        expect(labelsFor(serviceRequest({ status }), user), status).toContain(
          '«Решена» · решить заявку',
        );
      }
      // A hold taken from an open status is still resolvable, from «Решена» it is not.
      expect(labelsFor(heldServiceRequest('in_work'), user)).toContain('«Решена» · решить заявку');
      expect(labelsFor(heldServiceRequest('new'), user)).toContain('«Решена» · решить заявку');
      expect(labelsFor(heldServiceRequest('done'), user)).not.toContain('«Решена» · решить заявку');
    }
  });

  it('из закрытых статусов её нет ни у кого', () => {
    for (const user of [serviceOperator(), admin()]) {
      for (const status of ['done', 'accepted', 'cancelled'] as const) {
        expect(labelsFor(serviceRequest({ status }), user), status).not.toContain(
          '«Решена» · решить заявку',
        );
      }
    }
  });

  it('исполнитель, заявитель и подрядчик её не видят', () => {
    const request = assignedServiceRequest({ status: 'in_work' });
    for (const user of [serviceExecutor(), serviceInHouseExecutor(), serviceCustomer()]) {
      expect(labelsFor(request, user)).not.toContain('«Решена» · решить заявку');
    }
    // The operator of the contractor company holds the status right but not the profile.
    const contractor = authUser({
      role: 'operator',
      counterpartyType: 'service',
      counterpartyId: 'cp-1',
    });
    expect(labelsFor(request, contractor)).not.toContain('«Решена» · решить заявку');
  });

  it('главный шаг — там, где ждут оператора: у подрядчика в работе', () => {
    const contractor = estimatePendingServiceRequest({
      status: 'in_work',
      service: { id: 'cp-1', name: 'КопиЛайт' },
    });
    const primary = (request: ServiceRequestDto) =>
      itemsFor(request, serviceOperator())
        .filter((item) => item.primary)
        .map((item) => item.key);
    expect(primary(contractor)).toEqual(['resolve']);
    // On a request of an own executor the operator is not waited for: no item is his main step.
    expect(primary(assignedServiceRequest({ status: 'in_work', service: null }))).toEqual([]);
  });
});

describe('откат решённой заявки (ADR 0257, решение 4)', () => {
  const admin = () => authUser({ role: 'admin' });

  it('без исполнителей администратору — «Новая», без возврата на доработку', () => {
    const labels = labelsFor(serviceRequest({ status: 'done' }), admin());
    expect(labels).toContain('«Новая» · откатить решённую заявку');
    expect(labels).not.toContain('«В работе» · вернуть на доработку');
  });

  it('с исполнителями — возврат на доработку, без отката в «Новую»', () => {
    const labels = labelsFor(assignedServiceRequest({ status: 'done' }), admin());
    expect(labels).toContain('«В работе» · вернуть на доработку');
    expect(labels).not.toContain('«Новая» · откатить решённую заявку');
  });

  it('откат в «Новую» — только причиной и только у администратора', () => {
    const request = serviceRequest({ status: 'done' });
    const [item] = itemsFor(request, admin()).filter(
      (candidate) => candidate.key === 'rollback-resolved',
    );
    expect(item?.toStatus).toBe('new');
    expect(item?.danger).toBe(true);
    expect(itemsFor(request, serviceOperator()).map((candidate) => candidate.key)).not.toContain(
      'rollback-resolved',
    );
  });
});

describe('подписи переходов (ADR 0161, решение 3)', () => {
  it('путь в «Отменена» из «В работе» один', () => {
    const labels = labelsFor(assignedServiceRequest({ status: 'in_work' }), serviceOperator());
    expect(labels.filter((label) => label.startsWith('«Отменена»'))).toEqual([
      '«Отменена» · отменить заявку',
    ]);
  });

  it('возврат из заморозки называет статус, из которого заявку отложили', () => {
    expect(labelsFor(heldServiceRequest('in_work'), serviceOperator())).toContain(
      '«В работе» · возобновить',
    );
    expect(labelsFor(heldServiceRequest('new'), serviceOperator())).toContain(
      '«Новая» · возобновить',
    );
  });

  it('откат приёма в работу не повторяет имя статуса дважды', () => {
    const labels = labelsFor(
      assignedServiceRequest({ status: 'in_work' }),
      authUser({ role: 'admin' }),
    );
    // The executors stay on the request, so the tag will say «Назначена» after the move (ADR 0252).
    expect(labels).toContain('«Назначена» · откатить приём в работу');
  });

  it('администратор возвращает отменённую и отменяет приёмку', () => {
    const admin = authUser({ role: 'admin' });
    expect(labelsFor(serviceRequest({ status: 'cancelled' }), admin)).toEqual([
      '«Новая» · вернуть отменённую заявку в работу',
    ]);
    expect(labelsFor(serviceRequest({ status: 'accepted' }), admin)).toEqual([
      '«Решена» · отменить приёмку',
    ]);
  });
});

describe('выключенность переносится вместе с причиной (ADR 0161, решение 5)', () => {
  it('«Закрыть работы» не заперто закрывающим документом: планки больше нет (ADR 0257)', () => {
    for (const files of [[], [serviceRequestFile('act')]]) {
      const request = assignedServiceRequest({ status: 'in_work', files });
      const [choice] = serviceStatusChoices(itemsFor(request, serviceExecutor()), request).filter(
        (item) => item.key === 'complete',
      );
      expect(choice?.label).toBe('«Решена» · закрыть работы');
      expect(choice?.disabled).toBeFalsy();
      expect(choice?.disabledReason).toBeUndefined();
    }
  });
});
