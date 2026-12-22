import { roleLabels, type Role } from '@technic/contracts';
import { config } from '../config';
import { assertOwnOrigin, type MailContent } from './mail-templates';

/**
 * Письма про доступ к порталу: подтверждение адреса, сброс пароля, уведомление о смене пароля,
 * решение администратора по заявке на регистрацию и заведение учётной записи вручную.
 *
 * Чего в этих письмах нет и не будет: пароля — ни нового, ни временного. Ссылка подтверждает
 * владение ящиком, а пароль человек задаёт сам на странице портала; отправленный почтой пароль
 * остаётся в ящике навсегда и годится для входа любому, кто до этого ящика доберётся.
 *
 * Имя получателя в письмах не используется намеренно: на этапе «забыли пароль» портал отвечает
 * одинаково и существующему адресу, и чужому, а обращение по имени выдало бы, что учётка есть.
 */

/**
 * Адрес страницы портала. Проверка живёт здесь, а не у каждого шаблона: ссылка обязана вести на
 * свой портал — письмо с чужим адресом, подписанное порталом, это фишинг с нашей подписью, а
 * `PUBLIC_ORIGIN` берётся из окружения и может быть задан неверно.
 */
function portalLink(path = '/'): string {
  const href = `${config.publicOrigin}${path}`;
  assertOwnOrigin(href, config.publicOrigin);
  return href;
}

/**
 * A link with a one-time token. The origin is checked on the address without the token: the token
 * does not affect the origin, and it would otherwise end up in the text of a possible error and in
 * the log.
 *
 * The token rides in the fragment, not the query: a fragment never leaves the browser, so it stays
 * out of the request line both nginx proxies log and out of the `Referer` of the page's API calls
 * (security review 21.12.2026). The pages still accept the old `?token=` of letters sent before
 * (`apps/web/src/pages/auth/linkToken.ts`).
 */
function link(path: string, token: string): string {
  return `${portalLink(path)}#token=${encodeURIComponent(token)}`;
}

function hours(seconds: number): string {
  const h = Math.round(seconds / 3600);
  if (h <= 1) return 'час';
  return h < 5 ? `${h} часа` : `${h} часов`;
}

export const VERIFY_SUBJECT = 'Подтвердите адрес электронной почты';

export function verifyEmailContent(token: string): MailContent {
  return {
    title: 'Подтверждение адреса',
    blocks: [
      {
        kind: 'paragraph',
        text: 'В портале «Техник» заведена заявка на регистрацию с этим адресом. Подтвердите, что ящик ваш, — после этого администратор сможет выдать доступ.',
      },
      { kind: 'link', href: link('/verify-email', token), label: 'Подтвердить адрес' },
      {
        kind: 'note',
        text: `Ссылка действует ${hours(config.mail.verifyTtl)}. Если заявку подавали не вы, письмо можно не читать: без подтверждения доступ не выдаётся.`,
      },
    ],
    footer: 'Письмо отправлено автоматически, отвечать на него не нужно.',
  };
}

export const RESET_SUBJECT = 'Восстановление доступа к порталу';

export function passwordResetContent(token: string): MailContent {
  return {
    title: 'Восстановление доступа',
    blocks: [
      {
        kind: 'paragraph',
        text: 'Кто-то запросил восстановление пароля для этого адреса в портале «Техник». Новый пароль вы зададите сами на странице портала.',
      },
      { kind: 'link', href: link('/reset-password', token), label: 'Задать новый пароль' },
      {
        kind: 'note',
        text: `Ссылка действует ${hours(config.mail.resetTtl)} и срабатывает один раз. Если пароль вы не запрашивали, ничего делать не нужно — текущий пароль продолжает работать.`,
      },
    ],
    footer: 'Письмо отправлено автоматически, отвечать на него не нужно.',
  };
}

export const PASSWORD_CHANGED_SUBJECT = 'Пароль изменён';

/**
 * Уведомление о состоявшейся смене пароля. Ссылки на вход здесь нет: письмо приходит и тогда,
 * когда пароль сменил не владелец, и единственное безопасное действие в этом случае —
 * восстановление доступа со страницы портала, а не переход по ссылке из письма.
 */
export function passwordChangedContent(): MailContent {
  return {
    title: 'Пароль изменён',
    blocks: [
      {
        kind: 'paragraph',
        text: 'Пароль учётной записи в портале «Техник» только что изменён. Все прежние сессии завершены — на других устройствах потребуется войти заново.',
      },
      {
        kind: 'paragraph',
        text: 'Если это были не вы, восстановите доступ через «Забыли пароль?» на странице входа и сообщите администратору портала.',
      },
    ],
    footer: 'Письмо отправлено автоматически, отвечать на него не нужно.',
  };
}

export const REGISTRATION_REJECTED_SUBJECT = 'Заявка на регистрацию отклонена';

/**
 * Отказ по заявке на регистрацию.
 *
 * Ссылки в письме нет намеренно: доступа у человека не появилось, и вести его в портал некуда —
 * на странице входа он получит только отказ, а ссылка в письме об отказе читается как приглашение.
 *
 * Ответ администратора идёт отдельным блоком, а не подклеивается в строку абзаца: это текст,
 * который набирал человек, и экранирует его `renderMail`; склей мы его здесь — первая же угловая
 * скобка из «ответа заявителю» уехала бы в почтовый клиент разметкой.
 */
export function registrationRejectedContent(message: string): MailContent {
  return {
    title: 'Заявка отклонена',
    blocks: [
      {
        kind: 'paragraph',
        text: 'Заявка на регистрацию в портале «Техник» с этим адресом электронной почты рассмотрена и отклонена.',
      },
      { kind: 'paragraph', text: message },
      {
        kind: 'note',
        text: 'Если отказ вышел по недоразумению, заявку можно подать заново на странице регистрации портала.',
      },
    ],
    footer: 'Письмо отправлено автоматически, отвечать на него не нужно.',
  };
}

export const REGISTRATION_APPROVED_SUBJECT = 'Доступ к порталу открыт';

/**
 * Заявка одобрена, доступ выдан.
 *
 * Пароля в письме нет и здесь: человек задал его сам при регистрации — портал только открыл
 * доступ, пароль он не менял и не пересылает (см. шапку файла).
 */
export function registrationApprovedContent(role: Role): MailContent {
  return {
    title: 'Доступ к порталу открыт',
    blocks: [
      {
        kind: 'paragraph',
        text: `Заявка на регистрацию в портале «Техник» рассмотрена, доступ выдан. Роль учётной записи — «${roleLabels[role]}»: она определяет, какие разделы портала вам видны и что в них можно делать.`,
      },
      { kind: 'link', href: portalLink(), label: 'Войти в портал' },
      {
        kind: 'note',
        text: 'Пароль — тот, который вы задали при регистрации: портал его не менял. Если пароль забылся, задайте новый через «Забыли пароль?» на странице входа.',
      },
    ],
    footer: 'Письмо отправлено автоматически, отвечать на него не нужно.',
  };
}

export const EMAIL_CHANGED_SUBJECT = 'Адрес учётной записи изменён';

/**
 * Письмо на **новый** адрес: чем теперь входить.
 *
 * Пароля здесь нет и он не менялся — меняли логин; сказать об этом нужно прямо, иначе человек,
 * получив письмо о смене, первым делом пойдёт восстанавливать пароль, который работает.
 */
export function emailChangedContent(newEmail: string): MailContent {
  return {
    title: 'Адрес учётной записи изменён',
    blocks: [
      {
        kind: 'paragraph',
        text: `Администратор портала «Техник» изменил адрес вашей учётной записи. Вход теперь по этому адресу: ${newEmail}. Пароль прежний — его смена не требуется.`,
      },
      { kind: 'link', href: portalLink(), label: 'Войти в портал' },
      {
        kind: 'note',
        text: 'Все прежние сессии завершены — на других устройствах потребуется войти заново, уже по новому адресу. Если пароль забылся, задайте новый через «Забыли пароль?» на странице входа.',
      },
    ],
    footer: 'Письмо отправлено автоматически, отвечать на него не нужно.',
  };
}

/**
 * Письмо на **прежний** адрес: сигнал владельцу ящика, что вход по нему больше не работает.
 *
 * Ссылки нет намеренно — по доводу письма о смене пароля: доступа по этому адресу не осталось, и
 * вести человека в портал некуда; ссылка в письме о потере доступа читается как приглашение
 * войти. Единственное действие, которое здесь имеет смысл, — связаться с администратором, и
 * названо оно словами, а не кнопкой.
 */
export function emailChangedNoticeContent(maskedNewEmail: string): MailContent {
  return {
    title: 'Адрес учётной записи изменён',
    blocks: [
      {
        kind: 'paragraph',
        text: `Администратор портала «Техник» изменил адрес учётной записи, привязанной к этому ящику, на другой (${maskedNewEmail}). Входить по этому адресу больше нельзя.`,
      },
      {
        kind: 'paragraph',
        text: 'Если смену запрашивали не вы, свяжитесь с администратором портала: с этого момента доступ к учётной записи имеет владелец нового адреса.',
      },
    ],
    footer: 'Письмо отправлено автоматически, отвечать на него не нужно.',
  };
}

export const ACCOUNT_CREATED_SUBJECT = 'Для вас заведена учётная запись';

/**
 * Учётную запись завёл администратор — заявки от человека не было.
 *
 * Почему это отдельное письмо, а не общее с одобрением заявки: там человек подавал заявку сам и
 * знает свой пароль, а здесь пароль назначил администратор, и человек про учётку вообще узнаёт из
 * этого письма. Совпадает только ссылка на портал, расходится главное — что делать с паролем;
 * одно письмо на два случая пришлось бы писать так расплывчато, что не помогло бы ни в одном.
 *
 * Сам пароль администратор передаёт лично: почтой портал пароли не отправляет (см. шапку файла).
 */
export function accountCreatedContent(role: Role): MailContent {
  return {
    title: 'Учётная запись заведена',
    blocks: [
      {
        kind: 'paragraph',
        text: `Администратор портала «Техник» завёл для вас учётную запись. Роль — «${roleLabels[role]}»: она определяет, какие разделы портала вам видны и что в них можно делать. Вход — по этому адресу электронной почты.`,
      },
      { kind: 'link', href: portalLink(), label: 'Войти в портал' },
      {
        kind: 'note',
        text: 'Пароль вам сообщит администратор портала лично: почтой пароли не отправляются. Если пароль не сообщили или он забылся, задайте новый через «Забыли пароль?» на странице входа.',
      },
    ],
    footer: 'Письмо отправлено автоматически, отвечать на него не нужно.',
  };
}

export const SSO_ACCESS_GRANTED_SUBJECT = 'Доступ к «АВТО» открыт';

/**
 * «Доступ открыт» (owner decision D11, ADR 0266): the administrator turned a person's su10 access
 * request into an account or tied it to an existing one, and the person learns that they can sign
 * in.
 *
 * The link is the explicit su10 entry, `/api/auth/oidc/login?returnUrl=/`, and not the portal's
 * `/login`: a person who has never signed in through su10 on this browser would land on the form
 * that asks for a portal password they do not have (a request-created account never told them one).
 * The entry goes to su10 and comes back signed in.
 *
 * Short on purpose, and the portal is «АВТО» here — the name on its su10 tile and in its title (owner
 * answer of 21.12.2026) — where the older letters of this file say «Техник». No password and no role
 * in the text: the role is the administrator's business, and a letter that named one would be stale
 * after the next edit.
 */
export function ssoAccessGrantedContent(): MailContent {
  return {
    title: 'Доступ открыт',
    blocks: [
      {
        kind: 'paragraph',
        text: 'Вам открыт доступ к «АВТО». Войдите через единый вход su10 по ссылке ниже.',
      },
      {
        kind: 'link',
        href: portalLink('/api/auth/oidc/login?returnUrl=/'),
        label: 'Войти через su10',
      },
    ],
    footer: 'Письмо отправлено автоматически, отвечать на него не нужно.',
  };
}
