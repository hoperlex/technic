import { App } from 'antd';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { ServiceReplyMailAttachResultDto } from '@technic/contracts';
import { serviceReplyMailApi, serviceReplyMailKeys } from '@entities/service-reply-mail';
import { errorMessage } from '@shared/lib';

/**
 * What a decision on a letter makes stale: the whole family — the badge, the list and the letter
 * itself — and nothing of the requests' own lists. Written once for both actions and for the refused
 * ones too: a 409 «already decided» means the list on the screen is out of date, and the one thing
 * that helps is to read it again.
 */
export function invalidateAfterMailLetterDecision(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: serviceReplyMailKeys.root });
}

/**
 * The result of an attach in words. Skipped files are named and not left to silence: the message is
 * in the discussion, and a person who expected the attachment to come with it must learn here that
 * it did not, and that the raw letter still holds it until its retention date.
 */
export function attachSummary(result: ServiceReplyMailAttachResultDto): string {
  const parts = [`Письмо привязано к заявке ${result.requestNumber}`];
  if (result.filesAttached > 0) parts.push(`вложений приложено: ${result.filesAttached}`);
  if (result.filesSkipped > 0) parts.push(`не приложено: ${result.filesSkipped}`);
  return parts.join(', ');
}

/**
 * `onAttached` is for what a message in a request's discussion makes stale — the request's feed, its
 * lists, the unread badge, the equipment card. That list is the chat's own (`useServiceChatInvalidate`
 * of the feature `service-chat`), and a feature may not import another feature, so the page that
 * composes the two passes it in: a copy of the list here would stop being true the day the chat adds
 * a key.
 */
export function useAttachMailLetter(
  onDone?: () => void,
  onAttached?: (result: ServiceReplyMailAttachResultDto) => void,
) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; requestNumber: number; note: string }) =>
      serviceReplyMailApi.attach(input.id, {
        requestNumber: input.requestNumber,
        ...(input.note === '' ? {} : { note: input.note }),
      }),
    onSuccess: (result) => {
      message.success(attachSummary(result));
      invalidateAfterMailLetterDecision(qc);
      onAttached?.(result);
      onDone?.();
    },
    onError: (error) => {
      message.error(errorMessage(error));
      invalidateAfterMailLetterDecision(qc);
    },
  });
}

export function useDiscardMailLetter(onDone?: () => void) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; note: string }) =>
      serviceReplyMailApi.discard(input.id, input.note === '' ? {} : { note: input.note }),
    onSuccess: () => {
      message.success('Письмо отброшено');
      invalidateAfterMailLetterDecision(qc);
      onDone?.();
    },
    onError: (error) => {
      message.error(errorMessage(error));
      invalidateAfterMailLetterDecision(qc);
    },
  });
}
