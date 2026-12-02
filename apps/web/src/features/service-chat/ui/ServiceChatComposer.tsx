import { useRef, useState } from 'react';
import { App, Button, Input, Select, Space, Tag, Typography, Upload } from 'antd';
import { PaperClipOutlined } from '@ant-design/icons';
import { useMutation } from '@tanstack/react-query';
import {
  chatMailNotice,
  chatMailTargets,
  isServiceRequestClosed,
  SERVICE_CHAT_MAX_FILES,
  serviceConsumablesHiddenFrom,
  serviceRequestStatusLabels,
  type ServiceChatMessageDto,
  type ServiceRequestDto,
} from '@technic/contracts';
import { serviceChatErrorLabels, serviceRequestsApi } from '@entities/service-request';
import { filesApi } from '@entities/file';
import { useAuth } from '@entities/session';
import { errorMessage, formatBytes } from '@shared/lib';
import { useServiceChatInvalidate } from '../model/invalidate';
import {
  addresseeOptions,
  DEFAULT_ADDRESSEES,
  normalizeAddressees,
  splitAddressees,
  type AddresseeValue,
} from '../model/addressees';

/** Подписи полей связаны с ними по `id`: своей формы у окна нет, а метка нужна и мыши, и экрану. */
const ADDRESSEE_FIELD = 'service-chat-addressees';
const BODY_FIELD = 'service-chat-body';

/** A file uploaded to the storage and not yet sent: only its id travels with the message. */
interface StagedFile {
  id: string;
  name: string;
  size: number;
}

/**
 * Почему поля ввода нет. Два разных ответа, и разница между ними существенна для человека:
 * закрытая заявка молчит для всех, а наблюдателю не дано писать ни в одном статусе (решение 3 ADR).
 * Общее «писать нельзя» заставляло бы гадать, ждать ли открытия заявки.
 */
function WhyReadOnly({ request }: { request: ServiceRequestDto }) {
  const closed = isServiceRequestClosed(request.status);
  return (
    <Typography.Text type="secondary">
      {closed
        ? `Заявка в статусе «${serviceRequestStatusLabels[request.status]}»: обсуждение только читается.`
        : 'Писать в обсуждении могут стороны заявки и её автор — остальным оно открыто на чтение.'}
    </Typography.Text>
  );
}

/**
 * Поле ответа: кому и что.
 *
 * Умолчание адресата — «Всем участникам»: реплика без адресата не бывает вовсе (на пометке держатся
 * и подсветка, и состав получателей будущего письма), а требовать выбор у каждого «ждём запчасть»
 * значило бы просить решение там, где его нет.
 *
 * Выбор «Всем участникам» гасит остальные пункты — зеркало серверной проверки (§3.3): «всем» и
 * «ещё вот этому» противоречат друг другу, и запрет, объяснённый ответом 400 после нажатия,
 * читался бы как поломка портала.
 */
export function ServiceChatComposer({
  request,
  onSent,
}: {
  request: ServiceRequestDto;
  onSent: (message: ServiceChatMessageDto, lastSeq: number) => void;
}) {
  const { message: toast } = App.useApp();
  const { user } = useAuth();
  const invalidate = useServiceChatInvalidate();
  /**
   * The server answers 403 to a file on a consumables request from the contractor's side (the
   * nomenclature is not his to see, and he could not open the file he sent). The picker is hidden by
   * the same contracts pair the card uses for the tabs, so the portal never offers what the server
   * refuses and the two cannot drift apart.
   */
  const attachHidden = serviceConsumablesHiddenFrom(request, user);
  const [addressees, setAddressees] = useState<AddresseeValue[]>(DEFAULT_ADDRESSEES);
  const [body, setBody] = useState('');
  const [staged, setStaged] = useState<StagedFile[]>([]);
  const [uploading, setUploading] = useState(0);
  /**
   * Files taken (uploaded or in flight). A ref, not state: the picker calls `beforeUpload` for every
   * chosen file in one tick, and a count read from state would be the same stale number for all of
   * them — ten more files than the limit would start uploading.
   */
  const taken = useRef(0);

  /**
   * The file goes to the storage at once (the same three steps every attachment of the portal
   * takes), and only its id waits for the send. The message route checks the id again — `active`,
   * uploaded by the sender, linked nowhere — so a stale chip cannot attach someone else's file.
   */
  const pick = async (file: File) => {
    if (taken.current >= SERVICE_CHAT_MAX_FILES) {
      toast.warning(`К сообщению можно приложить не больше ${SERVICE_CHAT_MAX_FILES} файлов`);
      return;
    }
    taken.current += 1;
    setUploading((n) => n + 1);
    try {
      const uploaded = await filesApi.upload(file);
      setStaged((list) => [
        ...list,
        { id: uploaded.id, name: uploaded.filename, size: uploaded.size },
      ]);
    } catch (e) {
      taken.current -= 1;
      toast.error(errorMessage(e));
    } finally {
      setUploading((n) => n - 1);
    }
  };

  /** A file taken back is discarded in the storage too; failing to do so only leaves it to the sweep. */
  const unstage = (file: StagedFile) => {
    taken.current -= 1;
    setStaged((list) => list.filter((item) => item.id !== file.id));
    void filesApi.remove(file.id).catch(() => undefined);
  };

  const mutation = useMutation({
    mutationFn: () =>
      serviceRequestsApi.sendChatMessage(request.id, {
        body: body.trim(),
        addressees: splitAddressees(addressees),
        fileIds: staged.map((file) => file.id),
      }),
    onSuccess: (result) => {
      // Реплика показывается сразу: ответ несёт её целиком, и ждать следующего опроса, чтобы
      // увидеть собственное сообщение, — худшее, что окно переписки может сделать.
      onSent(result.message, result.lastSeq);
      setBody('');
      setStaged([]);
      taken.current = 0;
      invalidate(request.id);
    },
    onError: (e) => toast.error(errorMessage(e, { ...serviceChatErrorLabels, fileIds: 'Файлы' })),
  });

  // Наблюдатель и закрытая заявка (§3.1): и то и другое сервер проверяет сам, а `canWrite` — его
  // же ответ. Второй копии правила здесь нет намеренно — она разошлась бы с ручкой молча.
  if (!request.chat.canWrite) return <WhyReadOnly request={request} />;

  return (
    <Space orientation="vertical" size={8} style={{ width: '100%' }}>
      <div>
        <label htmlFor={ADDRESSEE_FIELD}>Кому</label>
        <Select<AddresseeValue[]>
          id={ADDRESSEE_FIELD}
          mode="multiple"
          style={{ width: '100%' }}
          value={addressees}
          options={addresseeOptions(request.executors, addressees)}
          onChange={(next) => setAddressees(normalizeAddressees(next, addressees))}
          placeholder="Всем участникам"
        />
        {/*
          Who gets a letter — before «Отправить» (ADR 0159 decision 9, ADR 0227 E9). A message goes
          by mail ONLY to its addressees, and for a contractor without an account and for a
          requester who does not read the discussion the letter is the only carrier.

          The contract function writes the line from the server's answers: whether service letters
          go (`chat.mailEnabled`), whether the author's letter goes (`chat.requesterMailEnabled`),
          and whether the viewer is the author (`chat.participantSides`). A rule of the portal's own
          next to it would diverge from the server silently.
        */}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {chatMailNotice(chatMailTargets(splitAddressees(addressees)), request.chat)}
        </Typography.Text>
      </div>
      <div>
        <label htmlFor={BODY_FIELD}>Сообщение</label>
        <Input.TextArea
          id={BODY_FIELD}
          rows={3}
          // Тот же предел, что и у схемы: длиннее — это уже документ, и его подшивают вложением.
          maxLength={2000}
          showCount
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Например: ждём запчасть от поставщика, обещают к 3-му"
        />
      </div>
      {/*
        Files travel with the message (ADR 0254) and are open to every reader of the discussion:
        a portal upload is never «только службе» — that audience is for files that came by mail.
        The right to attach is the right to write (`chat.canWrite`, this component only renders
        for it), not `serviceRequests.files`.
      */}
      {!attachHidden && (
        <Space wrap size={8}>
          <Upload
            multiple
            showUploadList={false}
            disabled={mutation.isPending}
            beforeUpload={(file) => {
              void pick(file);
              return false;
            }}
          >
            <Button
              icon={<PaperClipOutlined />}
              loading={uploading > 0}
              disabled={mutation.isPending}
            >
              Прикрепить файл
            </Button>
          </Upload>
          {staged.map((file) => (
            <Tag
              key={file.id}
              closable={!mutation.isPending}
              onClose={(e) => {
                e.preventDefault();
                unstage(file);
              }}
              style={{ marginInlineEnd: 0 }}
            >
              {file.name} · {formatBytes(file.size)}
            </Tag>
          ))}
        </Space>
      )}
      <Button
        type="primary"
        loading={mutation.isPending}
        // Пустая реплика и реплика без адресата — отказ схемы; кнопка выражает его до нажатия. Файл
        // заменяет текст (ADR 0254), но не пока он ещё грузится: его идентификатора нет.
        disabled={(!body.trim() && staged.length === 0) || addressees.length === 0 || uploading > 0}
        onClick={() => mutation.mutate()}
      >
        Отправить
      </Button>
    </Space>
  );
}
