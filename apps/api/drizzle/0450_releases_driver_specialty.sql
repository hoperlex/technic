-- One release for the driver card: the specialty field and the choice of documents on creation
-- (ADR 0095, decision 9). No new decision, so the tail repeats the previous release
-- (versioning.yaml, decision-repeats-when-no-new-adr). No schema change and no data step: the entry
-- only tells people what changed. The feed date is the Moscow calendar day this migration reaches
-- users (ADR 0077).
-- Rollback of the feed entry: DELETE FROM app_releases WHERE seq = 163;

INSERT INTO app_releases (seq, version, released_on, title, adrs, items) VALUES (
  163, '0.1.152.0266', (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Moscow')::date,
  'Водители: специальность и выбор документов при заведении', '{95}',
  '[
    {"kind":"feature","text":"В окне водителя появилась «Специальность»: можно выбрать из должностей, уже записанных у людей, или вписать новую. Изменить её можно и в существующей карточке"},
    {"kind":"feature","text":"При заведении водителя отмечаются нужные документы: водительское удостоверение, удостоверение тракториста-машиниста, оба сразу или ни одного"},
    {"kind":"improvement","text":"Какой документ подставляется в путевой лист, по-прежнему определяется специальностью"}
  ]'::jsonb
);
