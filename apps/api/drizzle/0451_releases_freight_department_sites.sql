-- One release for the hotfix of the freight form of a department (ADR 0201, decision 5 amended). No
-- new decision, so the tail repeats the previous release (versioning.yaml,
-- decision-repeats-when-no-new-adr). No schema change and no data step: the entry only tells people
-- what changed. The feed date is the Moscow calendar day this migration reaches users (ADR 0077).
-- Rollback of the feed entry: DELETE FROM app_releases WHERE seq = 164;

INSERT INTO app_releases (seq, version, released_on, title, adrs, items) VALUES (
  164, '0.1.153.0266', (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Moscow')::date,
  'Заказ ТС: отдел выбирает свою площадку в грузоперевозке', '{201}',
  '[
    {"kind":"feature","text":"В заявке на грузоперевозку отдел с площадками может выбрать заказчиком не только себя, но и любую из своих площадок"},
    {"kind":"fix","text":"Поле «Объект/отдел» больше не остаётся пустым и заблокированным, когда выбор всего один, например после смены типа заявки"}
  ]'::jsonb
);
