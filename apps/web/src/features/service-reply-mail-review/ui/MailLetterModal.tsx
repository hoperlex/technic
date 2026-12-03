import { useEffect } from 'react';
import { Alert, App, Button, Descriptions, Form, Input, InputNumber, Spin, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import {
  SERVICE_REPLY_MAIL_NOTE_MAX,
  serviceReplyMailReasonLabels,
  type ServiceReplyMailAttachResultDto,
  type ServiceReplyMailAttachmentDto,
} from '@technic/contracts';
import { unmatchedMailLetterQuery } from '@entities/service-reply-mail';
import { FormModal } from '@shared/ui';
import { formatDateTime } from '@shared/lib';
import { useAttachMailLetter, useDiscardMailLetter } from '../model/actions';

/**
 * One unmatched letter: what it says, who sent it, why the portal could not place it — and the two
 * things a person may do with it, attach it to a request by number or throw it away.
 *
 * THE LETTER IS READ, NOT DOWNLOADED. The text is what the intake extracted (quotes and signature
 * cut), the attachments are names. The raw letter never reaches the browser: it is an unscreened file
 * from a stranger, kept for the retention period and for the attach, nothing else.
 *
 * WHY ATTACHING CAN BE OFF. The files of a letter are taken from its raw copy, which is deleted after
 * thirty days, and a letter over the size cap never had one; a letter that was stored but could not
 * be read has a raw and no text. The server says which with `attachable` (and `rawAvailable` for the
 * words): the button then stays dark and the text above it says what is left to do. The refusal is
 * repeated by the server for a page opened half an hour ago.
 *
 * ONE NOTE FIELD FOR BOTH DECISIONS. It is optional and goes to the letter's row and the audit, not
 * to the discussion: the message is the sender's words and nothing else.
 */

/** The attachment's state in the words of someone who has not seen the intake. */
function attachmentState(a: ServiceReplyMailAttachmentDto): string {
  if (a.state !== 'skipped') return 'в исходном письме';
  switch (a.reason) {
    case 'inline':
      return 'картинка из текста письма — не берётся';
    case 'winmail':
      return 'служебный файл почтовой программы — не берётся';
    case 'too_large':
      return 'слишком большой — не берётся';
    case 'over_limit':
      return 'сверх лимита файлов в сообщении — не берётся';
    case 'contractor_consumables':
      return 'файлы подрядчика к заявке на расходники не прикладываются';
    default:
      return 'не берётся';
  }
}

interface Values {
  requestNumber: number | null;
  note?: string;
}

const RAW_GONE_TEXT =
  'Исходного письма уже нет: вложения взять неоткуда. Письмо можно только отбросить.';
const UNREADABLE_TEXT = 'Письмо не удалось прочитать. Его можно только отбросить.';

export function MailLetterModal({
  letterId,
  onClose,
  onAttached,
}: {
  /** `null` — окно закрыто. */
  letterId: string | null;
  onClose: () => void;
  /** What the message in the request's discussion makes stale: the page that composes the chat passes it. */
  onAttached?: (result: ServiceReplyMailAttachResultDto) => void;
}) {
  const { modal } = App.useApp();
  const [form] = Form.useForm<Values>();
  const { data: letter, isLoading } = useQuery({
    ...unmatchedMailLetterQuery(letterId ?? ''),
    enabled: letterId !== null,
  });
  const attach = useAttachMailLetter(onClose, onAttached);
  const discard = useDiscardMailLetter(onClose);

  // The number the subject named is the first guess, unless that request is closed and cannot take
  // a message. Set at EVERY opening: the form of antd keeps the previous letter's values.
  useEffect(() => {
    if (!letterId) return;
    const hint = letter?.request;
    const named = hint && !hint.closed ? Number(hint.number.replace(/\D/gu, '')) : null;
    form.setFieldsValue({ requestNumber: named, note: '' });
  }, [letterId, letter?.request, form]);

  const note = (): string => form.getFieldValue('note')?.trim() ?? '';

  const onDiscard = () => {
    if (!letter) return;
    modal.confirm({
      title: 'Отбросить письмо?',
      // The confirmation names the consequence, not «are you sure»: the letter leaves the list for
      // good, and nothing in the portal brings it back.
      content: 'Письмо уйдёт из списка и в заявку не попадёт. Вернуть его в список нельзя.',
      okText: 'Отбросить',
      okButtonProps: { danger: true },
      cancelText: 'Отмена',
      onOk: () => discard.mutateAsync({ id: letter.id, note: note() }).catch(() => undefined),
    });
  };

  return (
    <FormModal
      title={letter?.subject || 'Письмо без темы'}
      open={letterId !== null}
      onCancel={onClose}
      onSubmit={() => form.submit()}
      confirmLoading={attach.isPending}
      okText="Привязать к заявке"
      okDisabled={!letter || !letter.attachable}
      footerExtra={
        <Button danger onClick={onDiscard} loading={discard.isPending} disabled={!letter}>
          Отбросить
        </Button>
      }
      width={640}
    >
      {isLoading || !letter ? (
        <Spin size="small" />
      ) : (
        <>
          <Descriptions size="small" column={1} style={{ marginBottom: 12 }}>
            <Descriptions.Item label="От кого">
              {letter.fromName ? `${letter.fromName} <${letter.fromAddress}>` : letter.fromAddress}
            </Descriptions.Item>
            <Descriptions.Item label="Принято">
              {formatDateTime(letter.receivedAt)}
            </Descriptions.Item>
            <Descriptions.Item label="Почему не распознано">
              {serviceReplyMailReasonLabels[letter.reason]}
            </Descriptions.Item>
            {letter.request ? (
              <Descriptions.Item label="Заявка из темы">
                {letter.request.number}
                {letter.request.closed ? ' — закрыта, писать в неё нельзя' : ''}
              </Descriptions.Item>
            ) : null}
          </Descriptions>

          <Typography.Paragraph
            style={{ whiteSpace: 'pre-wrap', maxHeight: 240, overflow: 'auto', marginBottom: 12 }}
          >
            {letter.text || 'В письме нет текста.'}
          </Typography.Paragraph>

          {letter.attachments.length > 0 ? (
            <ul style={{ paddingLeft: 20, marginBottom: 12 }}>
              {letter.attachments.map((a, index) => (
                <li key={`${a.name}-${index}`}>
                  {a.name}{' '}
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    ({attachmentState(a)})
                  </Typography.Text>
                </li>
              ))}
            </ul>
          ) : null}

          {!letter.attachable ? (
            <Alert
              type="warning"
              showIcon
              message={letter.rawAvailable ? UNREADABLE_TEXT : RAW_GONE_TEXT}
              style={{ marginBottom: 12 }}
            />
          ) : null}

          <Form<Values>
            form={form}
            layout="vertical"
            onFinish={(values) => {
              if (!values.requestNumber) return;
              attach.mutate({
                id: letter.id,
                requestNumber: values.requestNumber,
                note: values.note?.trim() ?? '',
              });
            }}
          >
            <Form.Item
              name="requestNumber"
              label="Номер заявки"
              extra="Письмо станет сообщением в обсуждении этой заявки, вложения увидит служба."
              rules={[{ required: true, message: 'Введите номер заявки' }]}
            >
              <InputNumber
                min={1}
                max={999_999_999}
                precision={0}
                controls={false}
                prefix="СО-"
                style={{ width: 200 }}
                disabled={!letter.attachable}
              />
            </Form.Item>
            <Form.Item name="note" label="Заметка (необязательно)">
              <Input.TextArea
                rows={2}
                maxLength={SERVICE_REPLY_MAIL_NOTE_MAX}
                placeholder="Остаётся в журнале письма, в обсуждение не попадает"
              />
            </Form.Item>
          </Form>
        </>
      )}
    </FormModal>
  );
}
