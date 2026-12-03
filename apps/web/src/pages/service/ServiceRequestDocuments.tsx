import { App, Button, Space, Typography } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  actsAsRequestCustomer,
  attachableServiceFileKinds,
  isServiceRequestClosed,
  SERVICE_FILE_KINDS,
  serviceFileKindLabels,
  serviceFilePurposeLabels,
  type ServiceRequestDto,
  type ServiceRequestFileDto,
} from '@technic/contracts';
import {
  ServiceDocumentUpload,
  serviceRequestKeys,
  serviceRequestsApi,
} from '@entities/service-request';
import { officeEquipmentKeys } from '@entities/office-equipment';
import { FileLinkList, filesApi } from '@entities/file';
import { useAuth } from '@entities/session';
import {
  mayActOnServiceRequest,
  serviceActionRow,
  serviceExecutorAssignment,
  serviceRequestCustomerFacts,
} from './serviceRequestRow';
import { serviceRequestErrorMessage as errorMessage } from '@entities/service-request';

/**
 * Основание денежного решения (Р5): его не снимает никто и никогда (Р6, замок сервера под
 * блокировкой). Умолчание `closing_evidence` — окно выката: старое приложение роли не отдаёт, и её
 * отсутствие означает обычное вложение, а не «роль неизвестна».
 */
function isEstimateBasis(file: ServiceRequestFileDto): boolean {
  return (file.purpose ?? 'closing_evidence') === 'estimate_basis';
}

/**
 * The documents of a request by kind (§9.4). Not one heap: a reader looks for the act or the
 * invoice, and among eight files that answer is lost.
 *
 * No banner says what is missing (ADR 0257, section 3): the closing document is nobody's duty any
 * more, and the queue «Ожидаются документы» that the banner explained is gone. The upload is shown
 * by the right `serviceRequests.files` as before — and the contractor no longer holds it (section 2,
 * decision 6), so he sees the list and no upload, with no check of his own here.
 */
export function ServiceRequestDocuments({ request }: { request: ServiceRequestDto }) {
  const { message } = App.useApp();
  const { can, user } = useAuth();
  const qc = useQueryClient();
  /*
   * Виды подшивки считает КОНТРАКТ (ADR 0160, решение 7), а не портал: своей копии правила здесь
   * больше нет. Копий было три — таблица маршрута (`FILE_KIND_STATUSES`), эта и матрица видимости,
   * — и две из них уже разошлись: портал предлагал «Вложение» в любом незакрытом статусе, а сервер
   * принимал его только в «Новая», «В работе» и «Решена». Расхождение читалось как поломка портала
   * («выбрал вид — получил отказ»), и чинить его в третий раз копией значило бы завести четвёртую.
   *
   * ПОВЕДЕНИЕ ПОРТАЛА ОТ ЭТОГО МЕНЯЕТСЯ, и намеренно: «Вложение» здешняя копия разрешала в любом
   * незакрытом статусе, а серверная таблица — только в «Новая», «В работе» и «Решена». Разница
   * выпадает на статусы «Согласована ИТ», «Назначена», «Диагностика» и «Смета на согласовании» —
   * все четыре мёртвые (Р1, Р2, 0197), и живой заявки в них не бывает, но заявки-наследие и
   * история в них есть. Это не потеря возможности: сервер на такую подшивку и раньше отвечал
   * `422` — портал перестал обещать то, чего не бывает.
   *
   * Аудитория — второй сомножитель того же вопроса (Р9): заявителю положен единственный вид,
   * «Вложение», и берётся она из DTO, а не считается по правам. Иначе выходит «подшил и потерял» —
   * человек кладёт файл видом «Счёт», и тот исчезает из его же карточки.
   *
   * Статус — «эффективный» (Р110): у отложенной заявки виды документов считаются по тому статусу,
   * из которого её отложили. Заморозка останавливает ход заявки, а не жизнь вокруг неё — вложение
   * к отложенной «В работе» то же самое, — и тем же правилом решает сервер
   * (`assertFileKindAllowed`). Считай портал по `on_hold`, он предлагал бы вид, на котором придёт
   * отказ, а нужный не предложил бы вовсе.
   *
   * Сторона — третий сомножитель (план аудита исполнителей, Р3): акт и счёт кладёт исполнитель либо
   * тот, кто ведёт заявку, а `serviceRequests.finance` сам по себе подшивку не разрешает. Признаки
   * назначения считает общий адаптер (`serviceExecutorAssignment`) — тот же, каким их читают меню
   * действий и вкладка объёма работ; своей формулы здесь нет, иначе форма предлагала бы ИТ-службе
   * «Акт», на котором сервер ответит 403.
   *
   * Сама заявка — четвёртый сомножитель (Р5, Н17): вид «Объём работ» не предлагается там, где
   * объёма работ не бывает, — у внутреннего ремонта этап снят целиком (Р4). Пара «вид + подрядчик»
   * приходит готовой из `serviceActionRow` — того же перевода карточки, каким её читают предикаты
   * действий; собери мы её здесь литералом, признак разошёлся бы с меню и вкладкой на первой же
   * правке. Видимость УЖЕ подшитого документа этим не отнимается: `SERVICE_FILE_KINDS` ниже
   * перечисляет все виды, и историческая бумага внутренней заявки остаётся читаемой.
   */
  const kinds = attachableServiceFileKinds(
    request.heldFromStatus ?? request.status,
    request.audience,
    user,
    serviceExecutorAssignment(request, user),
    serviceActionRow(request),
    can,
  );

  /*
   * Страж стороны заказчика (план профилей оргтехники, Р6) — тот же предикат контрактов, каким
   * сервер стережёт общий вход изменяющих ручек, и подшивка с её снятием стоят там же, что правка
   * и удаление: держатель набора «Заявитель» у роли без оси кладёт бумаги только в СВОЮ заявку.
   * Чтение у такой роли глобально, и без этого условия форма загрузки висела бы на каждой чужой
   * строке, отвечая 403 после выбора файла.
   *
   * У всех прочих предикат отвечает «да» — правило сужает ровно одного субъекта, — поэтому условие
   * ничего не отбирает ни у исполнителя, ни у «Ведения», ни у распорядителя файлов.
   */
  const actsAsCustomer = actsAsRequestCustomer(user, serviceRequestCustomerFacts(request));

  /*
   * ОБЛАСТЬ ДЕЙСТВИЙ — ПЕРВЫЙ СОМНОЖИТЕЛЬ ОБЕИХ ДВЕРЕЙ (план
   * `docs/office-equipment-free-estimate-and-executor-scope-plan.md`, Р11). Подшивка и снятие —
   * такие же изменяющие ручки, как правка и переходы, и сервер закрывает их тем же общим входом.
   *
   * СЛУЧАЙ, РАДИ КОТОРОГО ОН ЗДЕСЬ: исполнитель, снятый с заявки СВОЕЙ площадки, при вкладке,
   * открытой до снятия. Стражу заказчика выше он по-прежнему свой — площадка действительно его, —
   * и без второго сомножителя вкладка показала бы ему форму загрузки и крестики снятия на заявке,
   * по которой сервер отвечает 403 на каждый файл. С ADR 0256 заявку он после обновления уже не
   * видит; здесь спрашивается область действий, как и прежде.
   *
   * Предикаты ПЕРЕМНОЖАЮТСЯ, а не заменяют друг друга: этот отвечает «в моей ли заявка области
   * действий», соседний — «моя ли это сторона». Назначенному исполнителю оба отвечают «да» на
   * заявке чужой площадки, и подшить акт по ней он может ровно как прежде.
   */
  const mayAct = mayActOnServiceRequest(request, user);

  // Снятие документа после приёмки — только у распорядителя файлов: заявка закрыта, и подшитая
  // бумага из неё не исчезает по решению стороны (Р29).
  const canAttach =
    mayAct &&
    can('serviceRequests.files') &&
    kinds.length > 0 &&
    !request.deletedAt &&
    actsAsCustomer;
  const canDetach =
    mayAct &&
    !request.deletedAt &&
    actsAsCustomer &&
    (can('files.manageAny') ||
      (can('serviceRequests.files') && !isServiceRequestClosed(request.status)));

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: serviceRequestKeys.root });
    void qc.invalidateQueries({ queryKey: officeEquipmentKeys.root });
  };

  const detach = useMutation({
    mutationFn: (fileId: string) => serviceRequestsApi.detachFile(request.id, fileId),
    onSuccess: () => {
      message.success('Документ снят');
      refresh();
    },
    onError: (e) => message.error(errorMessage(e)),
  });

  return (
    <Space orientation="vertical" size={16} style={{ width: '100%' }}>
      {SERVICE_FILE_KINDS.map((fileKind) => {
        const files = request.files.filter((file) => file.kind === fileKind);
        if (files.length === 0) return null;
        /*
         * Three fates of one document kind, and they are told apart here (Р5, Р6 of the plan
         * `docs/office-equipment-on-site-and-invoice-estimate-plan.md`).
         *
         * THE QUARANTINE COMES FIRST, before the role: the name of such an attachment is EMPTY, and
         * the common list would draw an empty link — «a file that broke somewhere» instead of «the
         * document is closed by an appeal». The row stays: «the proof is hidden» and «there was no
         * proof» are different facts, and erasing the first would rewrite the history of a money
         * decision.
         *
         * THE BASIS OF THE ESTIMATE HAS NO REMOVE BUTTON: the server refuses it always — the author
         * and the disposer of other people's files alike — and a button with one refusal behind it
         * is worse than none: a person presses it before reading the refusal and goes looking for a
         * way round. The reason and the one exit that remains are named by the line next to it, in
         * the words of the server's refusal (the quarantine by an appeal to the service). A
         * replacement by a new presentation is not named: the estimate circle is retired (ADR 0257)
         * and that door answers 422.
         *
         * The role is read with the default `closing_evidence`, the one the contracts predicate uses:
         * an old application does not send the field at all, and a missing value means today's
         * attachment, not «the role is unknown».
         */
        const quarantined = files.filter((file) => file.quarantined);
        const open = files.filter((file) => !file.quarantined);
        const basis = open.filter(isEstimateBasis);
        const ordinary = open.filter((file) => !isEstimateBasis(file));
        return (
          <div key={fileKind}>
            <Typography.Text strong>{serviceFileKindLabels[fileKind]}</Typography.Text>
            {ordinary.length > 0 && (
              <FileLinkList
                files={ordinary}
                maxNameWidth={420}
                onRemove={canDetach ? (file) => detach.mutate(file.id) : undefined}
              />
            )}
            {basis.length > 0 && (
              <>
                <FileLinkList files={basis} maxNameWidth={420} />
                <Typography.Text type="secondary">
                  {serviceFilePurposeLabels.estimate_basis}: этим счётом предъявлен объём работ, и
                  из заявки он не снимается никогда. Объём работ в портале больше не составляют,
                  поэтому заменить счёт нечем; секретный или чужой документ закрывают от доступа по
                  обращению в службу.
                </Typography.Text>
              </>
            )}
            {quarantined.map((file) => (
              <div key={file.id}>
                <Typography.Text type="secondary">
                  Документ закрыт по обращению: имя и ссылка скрыты, содержимое открыто только
                  разбору инцидента.
                </Typography.Text>
                {/* Снятие показывается ровно там же, где и у обычного вложения: карантин закрывает
                    ДОСТУП к содержимому, а прав на связь с заявкой не меняет, — и второе мнение
                    портала о правах здесь завело бы правило, которого нет у сервера. */}
                {canDetach && !isEstimateBasis(file) && (
                  <Button type="link" danger size="small" onClick={() => detach.mutate(file.id)}>
                    Удалить
                  </Button>
                )}
              </div>
            ))}
          </div>
        );
      })}

      {request.files.length === 0 && (
        <Typography.Text type="secondary">К заявке ничего не подшито</Typography.Text>
      )}

      {canAttach && (
        <ServiceDocumentUpload
          requestId={request.id}
          kinds={kinds}
          upload={filesApi.upload}
          // Свежая заявка из ответа вкладке не нужна — её перерисует список: карточка живёт
          // запросом, и гасить кэш здесь честнее, чем держать второй источник той же заявки.
          onUploaded={refresh}
        />
      )}
    </Space>
  );
}
