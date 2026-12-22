-- One release for the su10 single sign-on (ADR 0266): the stage 2 group sync with the «Заявки на
-- доступ» tab and the account links, and the stage 3 sign-in itself, the su10 session and the logout.
-- The two stages ship together (ADR 0266, runbook «su10 sign-in: deploy of stages 2 and 3»). No schema
-- change and no data step in this file: the tables are 0446–0448, and the entry only tells people what
-- changed. The feed date is the Moscow calendar day this migration reaches users (ADR 0077). The
-- numbers are 0449 and ADR 0266 because the stages took 0446–0448 and the ADR number first.
-- Rollback of the feed entry: DELETE FROM app_releases WHERE seq = 162;

INSERT INTO app_releases (seq, version, released_on, title, adrs, items) VALUES (
  162, '0.1.151.0266', (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Moscow')::date,
  'Вход через единый вход su10 и заявки на доступ', '{266}',
  '[
    {"kind":"feature","text":"На странице входа появилась кнопка «Войти через su10»: сотрудники, которым выдан доступ к АВТО в едином входе, входят без отдельного пароля портала. Вход по почте и паролю остаётся у всех — у водителей и подрядчиков ничего не меняется"},
    {"kind":"feature","text":"Если вы входили через su10, следующий заход сразу ведёт в единый вход; форма пароля — кнопкой «Назад» или по адресу /login?password=1"},
    {"kind":"feature","text":"В администрировании новая вкладка «Заявки на доступ»: люди, которым выдали доступ к АВТО в su10, появляются там сразу, ещё до первого входа. Учётку можно создать, привязать к существующей или отклонить заявку; учётка с той же почтой привязывается сама, кроме учёток администраторов"},
    {"kind":"improvement","text":"В «Пользователях» видно, связана ли учётка с единым входом, и связь можно снять"},
    {"kind":"improvement","text":"Если доступ к АВТО отозвали в su10, у связанной учётки закрывается и вход по паролю"},
    {"kind":"improvement","text":"В меню учётки появилось «Выйти везде»"}
  ]'::jsonb
);
