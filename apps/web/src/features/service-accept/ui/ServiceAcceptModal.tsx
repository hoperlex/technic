import { useEffect } from 'react';
import { App, Form, Input, Space } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { canCoordinateServiceRequests, type ServiceRequestDto } from '@technic/contracts';
import {
  ServiceHint,
  ServiceRequestContext,
  serviceRequestKeys,
  serviceRequestsApi,
} from '@entities/service-request';
import { officeEquipmentKeys } from '@entities/office-equipment';
import { FormModal, useFormBlockers } from '@shared/ui';
import { errorMessage } from '@shared/lib';
import { useAuth } from '@entities/session';

export type AcceptMode = 'accept' | 'rework';

/**
 * Acceptance and return for rework (§9.3) — two answers to the same closed request, hence one
 * window with two modes: the person decides on the same facts, and only the price of the decision
 * differs. The return's price is high — the completion marks and the computed warranties are erased
 * — so it requires a reason and has a red button.
 *
 * NO CLOSING DOCUMENT IS ASKED FOR, AND NONE IS UPLOADED HERE (ADR 0257, section 3). The bar was
 * moved off the acceptance by plan Н8 and off the whole cycle by section 2: the service writes by
 * email, its paper arrives as a chat attachment, and the contractor no longer uploads. The upload
 * zone and the warning «работа предъявлена без бумаги» that stood in this window had no reader left;
 * «Ведение» attaches a mailed document on the «Документы» tab of the card.
 */
export function ServiceAcceptModal({
  request,
  mode,
  onClose,
}: {
  /** `null` — окно закрыто. */
  request: ServiceRequestDto | null;
  mode: AcceptMode;
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const { can, user } = useAuth();
  const qc = useQueryClient();
  const [form] = Form.useForm<{ text?: string }>();
  const blockers = useFormBlockers(form);
  const rework = mode === 'rework';

  useEffect(() => {
    if (request) form.resetFields();
  }, [request, mode, form]);

  const mutation = useMutation({
    mutationFn: () =>
      rework
        ? serviceRequestsApi.rework(request!.id, {
            reason: text().trim(),
            version: request!.version,
          })
        : serviceRequestsApi.accept(request!.id, {
            comment: text().trim(),
            version: request!.version,
          }),
    onSuccess: () => {
      message.success(rework ? 'Заявка возвращена в работу' : 'Работы приняты');
      void qc.invalidateQueries({ queryKey: serviceRequestKeys.root });
      void qc.invalidateQueries({ queryKey: officeEquipmentKeys.root });
      onClose();
    },
    onError: (e) => message.error(errorMessage(e)),
  });

  /** Значение поля берётся у формы: окно об этом ничего не помнит и хранить не должно. */
  const text = () => form.getFieldValue('text') ?? '';

  const submit = () => {
    // Причина возврата — обязательное поле, а не тост поверх окна: правят её здесь же (ADR 0094).
    if (blockers.raise({ text: rework && !text().trim() && 'Укажите, что доделать' })) return;
    mutation.mutate();
  };

  /*
   * Кому положены пояснения (Р11). Считает вызывающий, а не `ServiceHint`: слой сущностей
   * `AuthContext` не видит, и правило «кому положены пояснения» живёт единственной функцией
   * контрактов — своя формула здесь разошлась бы с соседними экранами молча.
   */
  const coordinator = canCoordinateServiceRequests(user, can);

  return (
    <FormModal
      title={
        rework
          ? `Вернуть на доработку ${request?.displayNumber ?? ''}`
          : `Принять работу ${request?.displayNumber ?? ''}`
      }
      open={!!request}
      onCancel={onClose}
      onSubmit={() => form.submit()}
      confirmLoading={mutation.isPending}
      okText={rework ? 'Вернуть на доработку' : 'Принять'}
      okDanger={rework}
      width={520}
    >
      {request && (
        <Space orientation="vertical" size={12} style={{ width: '100%' }}>
          <ServiceRequestContext request={request} />
          {/* What the click means: the price of the return is a warning, the acceptance is an
              explanation. Given by R11: «Ведение», who takes both decisions, reads both bars as
              before; a requester who got here through his own request is not shown the
              explanation, and the price of the return folds into a line — but does not vanish,
              otherwise the erased completion would surprise him. */}
          <ServiceHint
            coordinator={coordinator}
            level={rework ? 'warning' : 'info'}
            title={rework ? 'Факт закрытия будет стёрт' : 'Работы закрыты'}
            description={
              rework
                ? 'Отметки выполнения и дата закрытия снимутся: заявка вернётся в работу. Документы останутся на месте.'
                : `Исполнитель: ${request.service?.name ?? '—'}. После приёмки заявка закрыта: документы подшить к ней можно и потом.`
            }
          />

          <Form form={form} layout="vertical" onFinish={submit} {...blockers.formProps}>
            <Form.Item
              name="text"
              label={rework ? 'Что доделать' : 'Комментарий'}
              style={{ marginBottom: 0 }}
            >
              <Input.TextArea
                rows={3}
                maxLength={1000}
                autoFocus
                placeholder={
                  rework
                    ? 'Причина возврата: она уйдёт в историю и будет видна исполнителю'
                    : 'Необязательно'
                }
              />
            </Form.Item>
          </Form>
        </Space>
      )}
    </FormModal>
  );
}
