import { Typography } from 'antd';
import type { ServiceChatMessageDto } from '@technic/contracts';
import { FileLinkList } from '@entities/file';

/**
 * Files of one message in the feed (ADR 0254).
 *
 * The server has already cut the list for THIS reader (`isChatAttachmentVisible`): what is here may
 * be opened, and what is not is only COUNTED in `hiddenAttachments`. The portal draws both and
 * decides nothing — a second copy of «who sees a mail-born file» would show a link the download
 * answers with 404, or hide one that opens.
 *
 * A file the service side received by mail is marked «только службе» for the readers who do see it,
 * so «Ведение» knows the requester will not find it in his feed. The requester gets the opposite
 * line — «доступно службе» — and nothing else: no name, no size, no type of what he cannot open.
 */
export function ServiceChatAttachments({
  message,
}: {
  // Optional on purpose: the portal and the API restart one after the other, and a message from the
  // previous release has neither field. The contract says «always», this component survives the
  // window in which it is not true.
  message: Partial<Pick<ServiceChatMessageDto, 'attachments' | 'hiddenAttachments'>>;
}) {
  const attachments = message.attachments ?? [];
  const hiddenAttachments = message.hiddenAttachments ?? 0;
  if (attachments.length === 0 && hiddenAttachments === 0) return null;

  // A quarantined file arrives without a name (`quarantined`): a link with an empty caption would
  // read as a broken row, so it is named in words and not offered for opening.
  const locked = attachments.filter((file) => file.quarantined).length;
  const open = attachments.filter((file) => !file.quarantined);
  const forAll = open.filter((file) => file.audience === 'all');
  const forService = open.filter((file) => file.audience === 'service');

  return (
    <div style={{ marginTop: 4 }}>
      {forAll.length > 0 && <FileLinkList files={forAll} maxNameWidth={260} />}
      {forService.length > 0 && (
        <>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            Только службе (получено по почте):
          </Typography.Text>
          <FileLinkList files={forService} maxNameWidth={260} />
        </>
      )}
      {locked > 0 && (
        <div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {locked === 1 ? 'Файл скрыт по обращению' : `Файлов скрыто по обращению: ${locked}`}
          </Typography.Text>
        </div>
      )}
      {hiddenAttachments > 0 && (
        <div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {hiddenAttachments === 1
              ? 'Вложение доступно службе'
              : `Вложения доступны службе: ${hiddenAttachments}`}
          </Typography.Text>
        </div>
      )}
    </div>
  );
}
