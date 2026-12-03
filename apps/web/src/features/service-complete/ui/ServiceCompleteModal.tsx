import { useEffect, useMemo, useState } from 'react';
import { Alert, App, DatePicker, Form, Input, Typography } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  canCoordinateServiceRequests,
  type CompleteServiceRequestInput,
  type ServiceRequestDto,
} from '@technic/contracts';
import {
  consumableFailureText,
  ServiceHint,
  ServiceRequestContext,
  serviceRequestKeys,
  serviceRequestsApi,
} from '@entities/service-request';
import {
  officeEquipmentConsumableKeys,
  officeEquipmentKeys,
  officeEquipmentPurchaseKeys,
} from '@entities/office-equipment';
import { useAuth } from '@entities/session';
import { FormModal, useFormBlockers } from '@shared/ui';
import { errorMessage } from '@shared/lib';
import {
  completeBody,
  completeFormValues,
  completeIssue,
  completeMode,
  type CompleteFormValues,
} from '../model/completeForm';
import { ConsumableLines } from './ConsumableLines';

/** The work date cannot be cleared (`allowClear={false}`); a stray empty value keeps the last one. */
const keepDate = (date: Dayjs | null, previous: Dayjs) => date ?? previous;

/**
 * Closing the works by the executor (§9.3). Three windows in one, because the arc is one: a repair
 * gives a date and words, consumables say how much of what was issued (§6.2), and consumables of a
 * contractor only hand the request to acceptance. Which one is open is `completeMode`.
 *
 * ESTIMATE ROWS, THE ACT DISCOUNT AND THE COMPUTED TOTAL ARE GONE (ADR 0257, section 3). The
 * estimate circle is retired, the server writes no total and no warranty for a repair, and a window
 * that asked for rows would show a form whose answers nobody reads. «Принудительно закрыть без
 * документа» is gone too: the closing-document bar it overrode no longer exists, and the operator
 * who closes a request whose work he did not see goes through «Решена» with a reason
 * (`features/service-resolve`), not through the executor's window.
 *
 * A consumables request keeps its warehouse step: the default fact "as much as was asked" is set by
 * the form (R3), and the write-off goes in the same transaction as the move to «Решена» (R5): a
 * shortage cancels the closing whole and arrives as a text naming the item, the stock and both
 * lawful ways out (R7).
 *
 * THE STATE IS AN ANTD FORM (Q7, ADR 0094). Consumable lines are a `Form.List`, and every check is
 * a rule of the field at fault: a refused click marks the fields, scrolls to the first and flashes,
 * instead of a toast in the corner. The body is pinned by `test/service-complete-body.test.tsx`.
 *
 * The form is rendered WITHOUT a `<form>` element (`component={false}`). The window never closed
 * the works on Enter, and a `<form>` would start doing it where only one single-line input is
 * left — the work date: the browser's implicit submission fires there, and Enter is exactly the key
 * that confirms a date typed into the picker. Without the element `form.submit()` still runs
 * validation and `onFinish`, so the button is the only way to close, as before; the flash class of
 * `useFormBlockers` goes on the wrapper instead.
 */
export function ServiceCompleteModal({
  request,
  onClose,
}: {
  /** `null` — the window is closed. It opens in status «В работе». */
  request: ServiceRequestDto | null;
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const { user, can } = useAuth();
  const qc = useQueryClient();
  const [form] = Form.useForm<CompleteFormValues>();
  const { className: blockersClass, ...blockersHandlers } = useFormBlockers(form).formProps;
  /**
   * The server's refusal stays as a line in the window, not only as a toast: a stock shortage
   * names the item and the figure by which the person corrects the fact right here, and by then
   * the toast has faded.
   */
  const [failure, setFailure] = useState<string | null>(null);
  const mode = request ? completeMode(request) : null;
  /**
   * Who is owed explanations (R11): the holder of `serviceRequests.assign` — «Ведение» and the
   * administrator, no longer the IT service (ADR 0256). Asked through ONE contracts function rather
   * than a `can(...)` in place: eleven places ask this question, and spread over calls it would
   * have moved only halfway.
   */
  const coordinator = canCoordinateServiceRequests(user, can);

  /** The state the window opens with; the form resets to it whenever another request arrives. */
  const initial = useMemo(() => (request ? completeFormValues(request, dayjs()) : null), [request]);
  /*
   * What is on screen right now, for the total, the disabled reason field and the line under the
   * window. `preserve` reads the whole store — the rows' agreed quantities and prices included,
   * which no field edits. Merged over `initial`, because the watch catches up a render after the
   * store: on the first render it has nothing yet.
   */
  const watched = Form.useWatch([], { form, preserve: true });
  const values: CompleteFormValues | null = initial && { ...initial, ...watched };

  useEffect(() => {
    if (!request) return;
    form.resetFields();
    setFailure(null);
  }, [request, form]);

  /*
   * The first fault, in words under the window, before any click — the line the window has always
   * shown. The rules ask the same checks and mark the fields themselves.
   */
  const issue = values && mode ? completeIssue(values, mode) : null;

  const mutation = useMutation({
    mutationFn: (body: CompleteServiceRequestInput) =>
      serviceRequestsApi.complete(request!.id, body),
    onSuccess: () => {
      message.success('Работы закрыты — заявка ждёт приёмки');
      void qc.invalidateQueries({ queryKey: serviceRequestKeys.root });
      void qc.invalidateQueries({ queryKey: officeEquipmentKeys.root });
      // Closing consumables moves the warehouse in the same transaction (R5): the stock in the
      // directory and the journal feed are stale right now, and so is a purchase card, which
      // shows the position's stock of today next to its snapshot (`currentStock`).
      if (mode === 'consumable') {
        void qc.invalidateQueries({ queryKey: officeEquipmentConsumableKeys.root });
        void qc.invalidateQueries({ queryKey: officeEquipmentPurchaseKeys.root });
      }
      onClose();
    },
    onError: (e) => {
      const text = mode === 'consumable' ? consumableFailureText(e) : errorMessage(e);
      setFailure(text);
      message.error(text);
    },
  });

  /*
   * Reached only when every rule passed. The body is built from the whole store, not from the
   * validated values: the rows' ids and the lines' requested quantities belong to no field.
   */
  const finish = () => {
    if (!request || !mode) return;
    const state = form.getFieldsValue(true) as CompleteFormValues;
    mutation.mutate(completeBody(state, mode, request.version));
  };

  return (
    <FormModal
      title={
        mode === 'supplied'
          ? `Перевод в «Решена» ${request?.displayNumber ?? ''}`.trim()
          : request
            ? `Закрытие работ ${request.displayNumber}`
            : 'Закрытие работ'
      }
      open={!!request}
      onCancel={onClose}
      onSubmit={() => form.submit()}
      confirmLoading={mutation.isPending}
      okText={mode === 'supplied' ? 'Перевести в «Решена»' : 'Закрыть работы'}
      width={720}
    >
      {request && values && (
        <Form
          form={form}
          component={false}
          initialValues={initial ?? undefined}
          onFinish={finish}
          {...blockersHandlers}
        >
          <div
            className={blockersClass}
            style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
          >
            <ServiceRequestContext request={request} />
            {/*
             * Explanations go only to whoever coordinates requests (R11, E4). The executor and the
             * contractor's operator know the form, and the blue bars were asked away exactly for
             * them; they are read through `ServiceHint` of `entities`, not an own `Alert`: a shared
             * component placed in `features` would be out of reach of the neighbouring slices (N14).
             *
             * A repair has no bar for anyone: there is nothing to explain — a date and words.
             */}
            {mode === 'supplied' ? (
              <ServiceHint
                coordinator={coordinator}
                level="info"
                title="Расходники привозит подрядчик"
                description="Склад по этой заявке не двигается, отметок выдачи не нужно. Укажите дату — заявка уйдёт на приёмку."
              />
            ) : (
              mode === 'consumable' && (
                <ServiceHint
                  coordinator={coordinator}
                  level="info"
                  title="Отметьте, сколько выдали"
                  description="Умолчание — сколько просили. Расхождение объясняется причиной: выдали больше, меньше или не выдали вовсе."
                />
              )
            )}

            {/* The work date: the server counts nothing from it now but the completion day, and it
                is the only required field of a repair closing. */}
            <Form.Item name="completedOn" noStyle normalize={keepDate}>
              <DatePicker
                style={{ width: 220 }}
                format="DD.MM.YYYY"
                allowClear={false}
                aria-label="Дата выполнения"
              />
            </Form.Item>

            {mode === 'consumable' && <ConsumableLines />}

            {/*
             * Words about the work. For a repair they are the whole content of the closing, hence
             * its own label: «Что сделали» answers the question such a request is asked. It does
             * not become required: the customer asked for a date and an OPTIONAL comment, and an
             * invented requirement would make people type «сделал» for the sake of the button.
             */}
            <Form.Item name="comment" noStyle>
              <Input.TextArea
                rows={2}
                maxLength={1000}
                aria-label={mode === 'repair' ? 'Что сделали' : 'Комментарий'}
                placeholder={
                  mode === 'repair'
                    ? 'Что сделали — необязательно: например, заменили ролик подачи'
                    : 'Комментарий — необязательно'
                }
              />
            </Form.Item>
            {/* The server's refusal is shown as is (R7): it names the item, the stock and the way out. */}
            {failure && <Alert type="error" showIcon title={failure} />}
            {issue && <Typography.Text type="warning">{issue}</Typography.Text>}
          </div>
        </Form>
      )}
    </FormModal>
  );
}
