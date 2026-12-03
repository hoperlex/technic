import { useEffect } from 'react';
import { Alert, App, Form, Input, Space } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  moduleMailOutcomeLabels,
  resolveServiceRequestSchema,
  serviceRequestConsumablesAreOurs,
  type ServiceRequestDto,
} from '@technic/contracts';
import {
  ServiceRequestContext,
  serviceRequestErrorMessage,
  serviceRequestKeys,
  serviceRequestsApi,
} from '@entities/service-request';
import { officeEquipmentKeys } from '@entities/office-equipment';
import { isApiError } from '@shared/api';
import { FormModal, useFormBlockers } from '@shared/ui';

interface Values {
  reason?: string;
}

/**
 * The reason is the door's own rule (`resolveServiceRequestSchema.shape.reason`: trimmed, three
 * characters at least, a thousand at most), asked of the field and not copied into a literal here.
 * A copy would let the field accept what the door answers 400 to — the person would lose the
 * sentence they just wrote to a toast.
 */
const reasonRule = {
  validator: (_: unknown, value: string | undefined) => {
    const verdict = resolveServiceRequestSchema.shape.reason.safeParse(value ?? '');
    return verdict.success
      ? Promise.resolve()
      : Promise.reject(new Error(verdict.error.issues[0]?.message ?? 'Укажите причину'));
  },
};

/**
 * «Решена» by hand: the operator closes a request whose work was done elsewhere (ADR 0257,
 * decision 2). One field — the reason — and the sentence under it that says what the click does.
 * The closing window of the executor (a date, a comment) is a different step with a different
 * author and stays in `service-complete`; asking an operator for its fields is what the customer's
 * remark 8 removed.
 *
 * ON THE PHONE THE SAME WINDOW OPENS AS A SHEET FROM THE BOTTOM, as every form of the module does
 * (`FormModal`, ADR 0030): one field is the whole content, and nothing here knows the difference.
 *
 * The window lives inside the card when it is opened from there (ADR 0140): the caller owns the
 * place, this component only draws.
 */
export function ServiceResolveModal({
  request,
  onClose,
}: {
  /** `null` — the window is closed. */
  request: ServiceRequestDto | null;
  onClose: () => void;
}) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<Values>();
  const blockers = useFormBlockers(form);

  // The window is reopened on a neighbouring request: the previous reason must not be prefilled.
  useEffect(() => {
    if (request) form.resetFields();
  }, [request, form]);

  const mutation = useMutation({
    mutationFn: (reason: string) =>
      serviceRequestsApi.resolve(request!.id, { reason, version: request!.version }),
    onSuccess: (result) => {
      message.success('Заявка решена');
      /*
       * The letter of the closing is told here and not through the page's notice module: that one
       * lies a layer above, and a slice cannot reach it (the same answer as in the cancel window).
       * An error toast, not a warning — the per-file exception of ADR 0094 is for that module only.
       */
      const mail = result.mail;
      if (mail && mail !== 'queued' && mail !== 'not_needed' && mail !== 'event_off') {
        message.error(moduleMailOutcomeLabels[mail]);
      }
      void qc.invalidateQueries({ queryKey: serviceRequestKeys.root });
      void qc.invalidateQueries({ queryKey: officeEquipmentKeys.root });
      onClose();
    },
    onError: (e) => {
      /*
       * 409 gets words that say what to do: the request was moved in another window while this one
       * was open, and the card on screen is stale. The other refusals (403 «шаг ведущего заявку»,
       * 422 for a closed or archived request) are the server's own and name the cause.
       */
      const stale = isApiError(e) && e.status === 409;
      message.error(
        stale
          ? 'Заявку изменили в другом окне — обновите данные и повторите'
          : serviceRequestErrorMessage(e),
      );
      if (stale) void qc.invalidateQueries({ queryKey: serviceRequestKeys.root });
    },
  });

  // «Our shelf» consumables: the closing writes nothing off, and the person is told so before the
  // click rather than finding it in the history afterwards.
  const shelfUntouched =
    !!request &&
    serviceRequestConsumablesAreOurs({
      kind: request.kind,
      serviceCounterpartyId: request.service?.id ?? null,
    });

  return (
    <FormModal
      title={request ? `Решена: ${request.displayNumber}` : 'Решена'}
      open={!!request}
      onCancel={onClose}
      onSubmit={() => form.submit()}
      confirmLoading={mutation.isPending}
      okText="Решена"
      width={480}
    >
      {request && (
        <Space orientation="vertical" size={12} style={{ width: '100%' }}>
          <ServiceRequestContext request={request} />
          <Alert
            type="info"
            showIcon
            title="Заявка перейдёт в «Решена» без окна закрытия"
            description={
              <>
                Причина запишется в историю заявки, а заявитель получит письмо о закрытии.
                {shelfUntouched && ' Расходники со склада этим закрытием не списываются.'}
              </>
            }
          />
          <Form
            form={form}
            layout="vertical"
            onFinish={(values) => mutation.mutate((values.reason ?? '').trim())}
            {...blockers.formProps}
          >
            <Form.Item
              name="reason"
              label="Причина"
              rules={[reasonRule]}
              style={{ marginBottom: 0 }}
            >
              <Input.TextArea
                rows={3}
                maxLength={1000}
                autoFocus
                placeholder="Например: работы выполнены, акт пришёл по почте"
              />
            </Form.Item>
          </Form>
        </Space>
      )}
    </FormModal>
  );
}
