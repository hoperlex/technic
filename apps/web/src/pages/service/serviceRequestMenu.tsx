import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  PauseCircleOutlined,
  PlayCircleOutlined,
  RollbackOutlined,
  StopOutlined,
  UndoOutlined,
  UserSwitchOutlined,
} from '@ant-design/icons';
import {
  allowedServiceStatusTransitions,
  canAssignServiceExecutors,
  canResolveServiceRequest,
  canStartServiceWork,
  canDeclineServiceRequest,
  canResumeService,
  holdsServiceStatusRight,
  serviceIsFirstAssignment,
  serviceRequestConsumablesAreOurs,
  type ServiceRequestDto,
} from '@technic/contracts';
import type { HoldMode } from '@features/service-hold';
import { serviceAcceptLock, type ServiceMenuItem } from './serviceStatusChoices';
import type { ServiceMenuContext } from './serviceRequestModals';
import { serviceRequestExtraItems } from './serviceRequestExtras';
import { serviceReasonPrompts } from './serviceRequestPrompts';
import {
  mayActOnServiceRequest,
  serviceActionRow,
  serviceExecutorAssignment,
} from './serviceRequestRow';

/**
 * The list of a request's actions: what the subject may do and how it is labelled.
 *
 * Separate from the hook (`serviceRequestActions`) because the two are different subjects. The hook
 * owns the mutations, the confirmations and the windows — HOW an action is done; this file is
 * WHAT is available and what it is called. Availability lives in the contracts' predicates, so the
 * list is a pure function of the request and the subject and can be read whole without the query
 * cache.
 *
 * Items are found in two ways, and that is not inconsistency. Where the action is still a
 * transition (take into work, close the works, accept, cancel, hold), the CORRIDOR
 * `allowedServiceStatusTransitions` is asked — one function for the server and the portal. Where
 * the action stopped being a transition (assignment, decline, «Решена» by hand), there is no arc,
 * and the action's OWN predicate is asked. Looked for in the corridor, those items would vanish
 * from the screen silently: the server allows, the portal does not draw.
 *
 * The portal keeps no second map of the rules in either case: were it to drift from the server, a
 * button would lead to a 403 or vanish for whom the action is allowed, and it would show on the
 * screen, not in the tests.
 *
 * Only the MOVE of the request along the cycle is here. What is done around it without moving it
 * lives in the neighbouring module (`serviceRequestExtras`): the issue mark, urgency, the
 * discussion, the move of the equipment. The line is drawn by meaning, not by file length — the
 * move changes with the cycle, the circumstances live their own life — and the order of the items
 * follows it: the move first, then the circumstances, and the cancel last because it takes the
 * work away whole. The estimate items that used to stand between them are gone with the estimate
 * circle (ADR 0257).
 */

/*
 * Признак `primary` — главный шаг текущего состояния (Р117): к нему ведёт подпись «Вам: …» в
 * столбце состояния, и он же становится быстрой кнопкой. Он живёт прямо здесь, у пункта, а не
 * второй картой «статус → окно»: карта разошлась бы с набором действий на первом же изменении
 * цикла — строка звала бы к действию, которого в меню уже нет.
 */
export function serviceRequestMenuItems(
  request: ServiceRequestDto,
  ctx: ServiceMenuContext,
): ServiceMenuItem[] {
  // Архивной заявке ход не положен: её либо восстанавливают, либо сносят — это действия архива.
  if (request.deletedAt) return [];

  const assignment = serviceExecutorAssignment(request, ctx.user);
  /*
   * Строка заявки для предикатов Р11: состав исполнителей и непогашенное предъявление в том виде, в
   * каком их читают контракты. Считается один раз на весь набор — спрашивающих её пятеро.
   */
  const row = serviceActionRow(request);
  /*
   * ОБЛАСТЬ ДЕЙСТВИЙ — ПЕРВЫЙ СОМНОЖИТЕЛЬ КАЖДОГО ИЗМЕНЯЮЩЕГО ПУНКТА (план
   * `docs/office-equipment-free-estimate-and-executor-scope-plan.md`, Р11). Прежде набор спрашивал
   * только право и статус: предикаты вроде `canAssignServiceExecutors` про отношение субъекта к
   * ЭТОЙ заявке не знают вовсе — и бывшему исполнителю рисовалась бы кнопка «Изменить
   * исполнителей», на которую сервер отвечает 403. Обещаний, которых сервер не выполняет, модуль
   * избегает предикатами с ADR 0162, и это из того же ряда.
   *
   * Признак считается ОДИН РАЗ на весь набор и уходит соседним модулям параметром — ровно как
   * `row` и `assignment` рядом: второй его разбор внутри `serviceRequestExtras` разошёлся бы с
   * ходом заявки молча.
   *
   * Ветку «набор пуст» здесь не заводят: чтение и обсуждение областью действий не закрываются, а
   * пункт «Обсуждение» живёт как раз в наборе — верни мы отсюда пустой список, читающий потерял бы
   * единственный вход в переписку по заявке, которую видит. (Исполнительскому профилю с ADR 0256
   * видны только свои заявки, так что сегодня пустой набор у него невозможен; правило остаётся
   * общим для любого будущего слагаемого чтения.)
   */
  const mayAct = mayActOnServiceRequest(request, ctx.user);
  /*
   * The executors row goes into the corridor as its last argument (ADR 0257, decision 4): a request
   * resolved without executors is rolled back to «Новая», one with executors to «В работе», and
   * the corridor drops the arc the door would answer 422 to. Without the row the menu would draw
   * «Вернуть на доработку» for a request nobody can rework.
   */
  const allowed = allowedServiceStatusTransitions(
    request.status,
    ctx.user,
    assignment,
    ctx.can,
    row,
  );
  const has = (status: (typeof allowed)[number]) => allowed.includes(status);
  const items: ServiceMenuItem[] = [];
  const ask = ctx.modals.ask;
  // Действия «только с причиной» собраны отдельно: их четыре, и различаются они подписями, а не
  // поведением (`serviceRequestPrompts.ts`). Отмена в набор не входит — у неё своё окно (Р10).
  const prompts = serviceReasonPrompts(request);

  /*
   * Назначение переходом быть перестало (Р5): состав исполнителей пишет `PUT /:id/executors`, а
   * видно ли действие — отвечает предикат. Он же держит запрет переназначения под висящим
   * предъявлением: прежде его держал статус «Смета на согласовании», и, сняв статус, мы потеряли бы
   * запрет молча.
   */
  if (mayAct && canAssignServiceExecutors(row, ctx.user, ctx.can)) {
    // Первое назначение — главный шаг «Новой»; дальше это уже переназначение, то есть разбор
    // ошибки, а не ожидаемый ход. Признак читается по составу исполнителей, а не по статусу (Р11):
    // статус с ним лишь СОВПАДАЛ, и совпадать больше нечему.
    const first = serviceIsFirstAssignment(row);
    items.push({
      key: 'assign',
      label: first ? 'Назначить исполнителей' : 'Изменить исполнителей',
      icon: <UserSwitchOutlined />,
      primary: first,
      onClick: () => ctx.modals.assign(request),
    });
  }

  /*
   * «Принять в работу» (Р6) — from «Новой»: there is no intermediate «Назначенная» between the
   * creation and the work.
   *
   * ASKED BY THE PREDICATE, NOT BY THE CORRIDOR, although the move is still a transition. The
   * corridor opens the arc by a disjunction, one half of which (the estimate right) does not ask
   * about the assignment: by the corridor the item would be drawn for an unassigned request, and the
   * server would refuse — exactly the portal-vs-server drift the module guards against with
   * predicates. `canStartServiceWork` asks the status, the presence of executors and the side.
   *
   * The side is the executor OR «Ведение» (ADR 0257, decision 6): the people who do the work write
   * by email and do not open the portal, so the operator takes an ASSIGNED request into work for
   * them. A request nobody was given is closed by «Решить заявку», not started.
   *
   * The item stays in the menu although the action also became a quick button in the list row and
   * the card footer: removed, it would vanish on the phone, where the menu opens as a sheet.
   */
  if (mayAct && canStartServiceWork(row, ctx.user, assignment, ctx.can)) {
    items.push({
      key: 'start',
      label: 'Принять в работу',
      icon: <PlayCircleOutlined />,
      primary: true,
      toStatus: 'in_work',
      onClick: () => ctx.run.start(request),
    });
  }

  /*
   * Отказ переходом быть перестал вместе с назначением (Р7): отказавшийся стоит в «Новой», и
   * статуса заявке менять не нужно — меняется только состав. Частичный отказ от полного предикат не
   * отличает и отличать не должен: кого снимать — свою строку или всю компанию — решает ручка, а
   * «остался ли кто-то ещё» отвечает уже очередь.
   */
  if (mayAct && canDeclineServiceRequest(row, ctx.user, assignment, ctx.can)) {
    items.push({
      key: 'decline',
      label: 'Отказаться от заявки',
      icon: <CloseCircleOutlined />,
      danger: true,
      onClick: () => ask(prompts.decline),
    });
  }

  /*
   * «Решена» by hand (ADR 0257): the operator closes a request whose work was done elsewhere —
   * a reason and nothing else. It is NOT an arc of the corridor (`/status` stays the cancel and the
   * rollbacks, the operator still cannot close works), so the question is the contracts predicate
   * that the door itself asks, and the item carries `toStatus` by hand for the status tag.
   *
   * PRIMARY ONLY WHERE THE OPERATOR IS WAITED FOR: a contractor's request in work, whose next step
   * is the operator's («Вам: решить заявку», `serviceStepLabelFor`). On a request of an own
   * executor the main step stays «Закрыть работы», and a second «primary» would make the status
   * line's link pick whichever item comes first.
   */
  const resolvable = mayAct && canResolveServiceRequest(ctx.user, request);
  if (resolvable) {
    items.push({
      key: 'resolve',
      label: 'Решить заявку',
      icon: <CheckCircleOutlined />,
      primary: request.status === 'in_work' && request.waitingOn === 'operator',
      toStatus: 'done',
      onClick: () => ctx.modals.resolve(request),
    });
  }

  if (mayAct && request.status === 'in_work' && has('done')) {
    /*
     * On a consumables request with a contractor the person who presses the item issues nothing
     * (workflow-fixes plan Р8): «Закрыть работы» reads as a report of an issue, and the move is
     * only the hand-over of the request to acceptance. It is named for what it does. The move itself
     * and its permissions stay those of the item — only the words differ.
     *
     * The closing-document bar is gone (ADR 0257, section 2): the item is never disabled for a
     * missing paper, and the forced «close without a document» item went with it — the operator
     * closes through «Решить заявку».
     */
    const supplied =
      request.kind === 'consumable' &&
      !serviceRequestConsumablesAreOurs({
        kind: request.kind,
        serviceCounterpartyId: request.service?.id ?? null,
      });
    items.push({
      key: 'complete',
      label: supplied ? 'Перевести в «Решена»' : 'Закрыть работы',
      icon: <CheckCircleOutlined />,
      // The operator waited for on a contractor's request has «Решить заявку» as the main step.
      primary: request.waitingOn !== 'operator',
      toStatus: 'done',
      onClick: () => ctx.modals.complete(request),
    });
  }

  if (mayAct && request.status === 'done') {
    if (has('accepted')) {
      items.push({
        key: 'accept',
        label: 'Принять работу',
        icon: <CheckCircleOutlined />,
        toStatus: 'accepted',
        // The status line «Вам: принять работу» leads here too, to the same item. The lock of an
        // unverified subject (Р16) lifts both the line and the button itself.
        ...serviceAcceptLock(request),
        onClick: () => ctx.modals.accept(request, 'accept'),
      });
    }
    if (has('in_work')) {
      items.push({
        key: 'rework',
        label: 'Вернуть на доработку',
        icon: <RollbackOutlined />,
        danger: true,
        toStatus: 'in_work',
        onClick: () => ctx.modals.accept(request, 'rework'),
      });
    }
    /*
     * The way back for a request that was resolved WITHOUT executors (ADR 0257, decision 4): the
     * rework would end in `in_work`, which the executor-present trigger refuses for such a request,
     * so the administrator takes it back to «Новая» instead. The corridor is asked with the executors
     * row above, so the item and the rework are never drawn together for the same request.
     */
    if (has('new')) {
      items.push({
        key: 'rollback-resolved',
        label: 'Откатить в «Новую»',
        icon: <UndoOutlined />,
        danger: true,
        toStatus: 'new',
        // The status name already stands first in the list of transitions: «Новая · откатить в
        // «Новую»» would make the reader look for a difference between its halves.
        transitionLabel: 'откатить решённую заявку',
        onClick: () => ask(prompts.rollbackResolved),
      });
    }
  }

  /*
   * Rolling back «taken into work» (R13) is the only move along the live arc `in_work → new`, and
   * the arc had no item: the former «Вернуть в «Новую»» hung on `assigned`, removed with the status.
   *
   * This is NOT «unwinding the assignment». The reset matrix removes nothing on this arc
   * (`serviceResetOnTransition`), the executors stay on the request, and it returns to them —
   * «Принять в работу» is pressed again afterwards. Hence the label and the confirmation: had they
   * said «return the request to the operator», a person would expect a freed request and get the
   * same executors. The move needs no reason, and none may be invented: a reason was required by
   * the `assigned → new` arc, which removed the executor, and this rollback does not.
   *
   * THE PERMISSION IS ASKED SEPARATELY FROM THE ARC, the only item of this file for which the
   * corridor alone is not enough. The arc `in_work → new` comes into the corridor from
   * `SERVICE_ASSIGNER_TRANSITIONS`, that is by `serviceRequests.assign`, while the item goes to
   * `PATCH /:id/status`, guarded by `serviceRequests.status`. A subject that holds `assign` and
   * `hold` but not `status` would therefore draw the item and get a 403 «Недостаточно прав для
   * смены статуса». The «Системный администратор» (IT) profile was that subject until ADR 0256 took
   * `assign` off it; «Ведение» and the administrator hold both rights, so today only a hand-built
   * set reaches the case, and the question stays because the corridor and the door are two places.
   * Exactly what the handler will ask is asked: the contracts function `holdsServiceStatusRight`
   * that the door asks itself. Since workflow-fixes Р2 the guard of the door admits the cancel right
   * too, so the guard alone does not close this arc to such a subject — the per-target question
   * does, on the server and here.
   *
   * The same arc used to serve REassignment too — `PUT /:id/executors` itself returned a running
   * request to «Новая». It no longer does (ADR 0187), and the arc has one move left: this one.
   * Reassignment did not go anywhere — «Изменить исполнителей» lives as its own item with its own
   * predicate and does not ask the corridor at all.
   */
  if (
    mayAct &&
    request.status === 'in_work' &&
    has('new') &&
    holdsServiceStatusRight(ctx.user, 'new', ctx.can)
  ) {
    items.push({
      key: 'rollback-start',
      label: 'Вернуть в «Новую»',
      icon: <UndoOutlined />,
      danger: true,
      toStatus: 'new',
      // В списке переходов имя статуса уже стоит первым словом: «Новая · вернуть в «Новую»»
      // заставляло бы искать разницу между половинами подписи.
      transitionLabel: 'откатить приём в работу',
      onClick: () => ctx.run.rollbackStart(request),
    });
  }

  if (mayAct && request.status === 'accepted' && has('done')) {
    items.push({
      key: 'rollback-accept',
      label: 'Отменить приёмку',
      icon: <UndoOutlined />,
      danger: true,
      toStatus: 'done',
      onClick: () => ask(prompts.rollbackAcceptance),
    });
  }

  if (mayAct && request.status === 'cancelled' && has('new')) {
    items.push({
      key: 'reopen-request',
      label: 'Вернуть в работу',
      icon: <UndoOutlined />,
      toStatus: 'new',
      transitionLabel: 'вернуть отменённую заявку в работу',
      onClick: () => ask(prompts.reopenRequest),
    });
  }

  /*
   * Заморозка и выход из неё (Р103) — одним пунктом: это два конца одной остановки, и в каждом
   * статусе доступен ровно один из них. Дугу в `on_hold` выдаёт коридор — исполнителю её там нет
   * (Р105), и спрашивать роль здесь незачем; возврат коридором не выражается вовсе: цель у него
   * динамическая — статус, из которого заявку отложили (Р104), — поэтому право спрашивается тем же
   * предикатом, что и на сервере.
   */
  const holdMode: HoldMode | null = !mayAct
    ? null
    : request.status === 'on_hold'
      ? canResumeService(ctx.user, ctx.can)
        ? 'resume'
        : null
      : has('on_hold')
        ? 'hold'
        : null;
  if (holdMode) {
    items.push({
      key: holdMode,
      label: holdMode === 'resume' ? 'Возобновить' : 'Отложить',
      icon: holdMode === 'resume' ? <PlayCircleOutlined /> : <PauseCircleOutlined />,
      // У возврата цель динамическая и считается по заявке (`serviceResumeTarget`) — её подставляет
      // сама проекция: здесь про неё известно только то, что она есть.
      toStatus: holdMode === 'hold' ? 'on_hold' : undefined,
      onClick: () => ctx.modals.hold(request, holdMode),
    });
  }

  // Обстоятельства заявки — после её хода: сперва «что с ней делать дальше», потом «что при ней
  // поправить». Тем же порядком, каким набор действий записи вообще читается сверху вниз.
  items.push(...serviceRequestExtraItems(request, ctx, assignment, row, mayAct));

  // Отмена — последней и красной: она отнимает работу целиком, и место рядом с ходами по циклу
  // предлагало бы её наравне с ними. Окно у неё своё (Р10): у ремонта спрашивают ещё и решение
  // «что делаем вместо» с пометкой замены — единственный оставшийся вход для «чинить
  // нецелесообразно» там, где отказа по объёму работ больше не бывает.
  if (mayAct && has('cancelled')) {
    items.push({
      key: 'cancel',
      label: 'Отменить заявку',
      icon: <StopOutlined />,
      danger: true,
      toStatus: 'cancelled',
      onClick: () => ctx.modals.cancel(request),
    });
  }

  return items;
}
