/**
 * The intake of replies by mail (ADR 0258, `docs/runbook.md` «Оргтехника: включение приёма ответов
 * по почте»). What the worker's seam needs: the settings, the poller and its tick. The mailbox
 * transports are the device mailbox's (`../device-mail`), and the talk with the API is internal.
 */
export {
  describeDormancy,
  readServiceReplyMailConfig,
  type ServiceReplyMailConfig,
  type ServiceReplyMailDormancy,
  type ServiceReplyMailSettings,
} from './config';
export {
  startServiceReplyMailPoller,
  type ServiceReplyMailPoller,
  type ServiceReplyMailPollerDeps,
  type ServiceReplyMailTickResult,
} from './poller';
export {
  ReplyMailPausedError,
  ReplyMailTooLargeError,
  createReplyMailApi,
  type ReplyMailAccepted,
  type ReplyMailApi,
  type ReplyMailCursor,
  type ReplyMailSubmission,
} from './api-client';
