-- Office equipment, wave 2 of the customer remarks of 02.12.2026: replies by email into the request
-- discussion — outgoing letters ready for replies, the mail intake (shipped switched off until the
-- customer grants IMAP access) and the list of unmatched letters (ADR 0258, migration 0438) — and the
-- highlight of requests on the same unit within 30 days (ADR 0259, migration 0439). No schema change
-- in this file. The feed date is the Moscow calendar day this migration reaches users (ADR 0077).
-- Rollback of the feed entry: DELETE FROM app_releases WHERE seq = 160;

INSERT INTO app_releases (seq, version, released_on, title, adrs, items) VALUES (
  160, '0.1.149.0259', (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Moscow')::date,
  'Оргтехника: ответы по почте и подсветка дублей', '{258,259}',
  '[
    {"kind":"feature","text":"Заявки на один и тот же аппарат, заведённые в пределах 30 дней друг от друга, подсвечиваются в списке и на телефоне меткой «+N по аппарату» — у каждой из них, а не только у последней. Из заявки можно открыть все соседние, а в списке есть отбор «Есть другие за 30 дней». Отменённые и архивные заявки не считаются; заводить новую заявку метка не мешает"},
    {"kind":"improvement","text":"Ответ заявителя на письмо по его заявке теперь уходит в ящик службы оргтехники, как и ответы на письма службе, — раньше он уходил на общий адрес портала, который никто не читает. Подписи писем говорят, куда уйдёт ответ"},
    {"kind":"feature","text":"Подготовлен приём ответов по почте: ответ на письмо по заявке с её номером в теме будет появляться в «Обсуждении» заявки с пометкой «получено по почте от …», а вложения из писем будут видны службе, но не заявителю. Сейчас приём выключен — его включат, когда к порталу подключат почтовый ящик службы; до этого ответы, как и раньше, приходят в ящик службы оргтехники"},
    {"kind":"feature","text":"Когда приём включат, администратор и «Ведение» получат вкладку «Нераспознанные письма»: письма без номера заявки или от незнакомого адреса можно прочитать, привязать к нужной заявке или отбросить. Вкладка появится сама после включения приёма"}
  ]'::jsonb
);
