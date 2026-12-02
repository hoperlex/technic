-- The right `serviceRequests.assign` leaves the system set "Оргтехника: ИТ-служба"
-- (`office_equipment_it_approver`): requests are distributed only by «Ведение»
-- (`office_equipment_operator`) and the administrator (owner decision of 02.12.2026, survey on the
-- customer remarks; ADR 0256 in `docs/adr/`).
--
-- WHY. The IT service held `assign` since wave В5 of the request rework so that it could take a
-- foreign request by assigning itself. The owner's decision turns that around: an IT-only holder
-- sees and works only the requests assigned to it personally and the ones it authored (the read
-- scope lost its removed-from term, see ADR 0256), and the distribution stays with the people who
-- run the module. Everything that hung on the right goes with it, for the IT profile only: assigning
-- and reassigning, the executor candidates, the bulk "assign" operation, the estimate-exemption
-- disputes, the «operator» side of the «Ждут меня» queue and the coordinator hints of the portal.
-- «Ведение» and the administrator keep every one of them.
--
-- WHAT THE MIGRATION DOES.
--
--   · removes ONE row of `grant_permissions` — by the set code and the right. A targeted `DELETE`,
--     not "clean the right everywhere": a set assembled by an administrator by hand may hold
--     `serviceRequests.assign` legitimately (ADR 0106), and a catalog migration does not edit a
--     composition it does not own;
--   · rewrites the description of the set. The previous text (migration 0269) promised the
--     administrator that the set "assigns executors (including itself)" and sees "the requests of
--     all sites and departments" — neither is true any more. The description is read on the catalog
--     screen next to the name. Rewritten whole, not concatenated: `description || '…'` on a rerun
--     would add the sentence a second time;
--   · raises `auth_version` of the holders of the set — in the SAME statement as the removal, and
--     only when the removal found the row (see SESSIONS below);
--   · touches nothing else: not the roles, not `grant_roles`, not one row of `user_grants`, not the
--     right in the dictionary (`PERMISSIONS`, `PERMISSION_CATALOG`, the administrator's matrix) and
--     not the module-wide scope maps — see the optional hardening in ADR 0256.
--
-- WINDOW OF THE ROLL-OUT. The migration runs while the portal is up and BEFORE the application
-- restarts, so for a while the OLD server serves a catalog without the right. That is safe (nothing
-- is widened, nothing answers 500), but the old server does NOT refuse the assignment in that
-- window. The database rows are only one source of a principal's rights: the IT set is also a
-- system add-on, the server derives the add-ons from the set codes (`systemAddonsOf` in
-- `loadPrincipal`), and `can()` reads an add-on's rights from the contracts compiled into the
-- running release (`ROLE_ADDON_PERMISSION_SETS`), where the released IT add-on still lists
-- `assign`. So from the commit of this file until the restart the old server answers the
-- assignment routes exactly as before (200 where it was 200); the refusal appears with the new
-- code, whose add-on no longer lists the right, and it is a 403 of the route guard
-- (`requirePermission`), never an unhandled error. The old read scope (the removed-from trace
-- included) stays in force until the restart as well.
--
-- SESSIONS. Raising `auth_version` is the mechanism catalog changes of grants already use (0304,
-- 0370): the tab's next request gets 401, the transport refreshes silently, and the refreshed
-- session carries the permission list the server computes. Here it covers only the DATABASE
-- source of the right, and the bump is committed before the restart, so the refresh it forces is
-- answered by the OLD server, whose add-on source still lists `assign`: the refreshed list still
-- carries it. There is no second bump after the restart. An open tab therefore keeps drawing the
-- assignment menu item until its access token expires (`ACCESS_TOKEN_TTL_SECONDS`, 900 s by
-- default) and the next refresh is answered by the new server; a click in that gap gets a 403.
-- That is a menu that lags by at most one token lifetime, not a hole in the door. The bump is kept
-- because it is cheap, harmless and what a catalog edit of a set's rights does everywhere else;
-- it must not be read as "the tabs have the new list from the migration on".
-- Only the holders of THIS set are raised (not every account: `POST /auth/refresh` is limited to 10
-- per minute per client address, and an office behind one NAT refreshing all its tabs at once
-- would turn the 429 into a sign-out). A holder who also holds «Ведение» pays one silent refresh
-- for nothing — a superset on purpose, since computing "the IT set was the only source of
-- `assign`" in SQL would be a second copy of a rule that lives in the contracts.
--
-- IDEMPOTENT: the bump is bound to the row actually removed (`DELETE … RETURNING` feeds the
-- `UPDATE`), so a rerun on a migrated database or on a copy restored from a backup changes nothing
-- and logs nobody out.
--
-- THE GUARD. It is relative: it compares the state after the edit with a snapshot taken before it
-- and with the migration's own intent, never with a hard-coded size of a set, and the session
-- check demands "raised at least once", never "exactly once" (a login or a logout-all of the same
-- minute may raise a version too). On a quiet database it can fire only if the statements
-- themselves did something other than they say. The migration does not run on a quiet database,
-- though: the live server keeps committing under READ COMMITTED, so a grant or a revoke of a system
-- set that commits between the snapshot and the check changes a holder or rights count and
-- aborts the release. That abort is safe — the transaction rolls back and nothing is half-applied
-- — and the right answer to any firing of the guard is to stop before the restart and rerun.
--
-- REVERSIBILITY. The schema does not change; one row and one description of one catalog table.
-- Rollback — `INSERT INTO grant_permissions (grant_id, permission)` for this set and the previous
-- description, together with the rollback of the contracts (a set that differs from the declaration
-- turns the catalog guard test red the same day). A right without a door and a door without a right
-- are equally safe: `can()` answers a refusal to a right the principal does not hold.

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 0. Snapshot BEFORE the edit: for every system set the number of rights and holders and whether
-- it held the right; for every account its session version. For the statements "only the IT set
-- changed", "the grants are not touched" and "the holders' sessions were raised".
--
-- `ON COMMIT DROP`: the tables live until the end of the migration's transaction and do not stay in
-- the database. A snapshot and not constants: the sets are issued to live accounts, and the numbers
-- "before" differ between production, a developer's database and one restored from a copy.

CREATE TEMP TABLE grant_snapshot_it_assign ON COMMIT DROP AS
SELECT g.code,
       (SELECT count(*) FROM grant_permissions gp WHERE gp.grant_id = g.id)::bigint AS rights,
       (SELECT count(*) FROM user_grants ug WHERE ug.grant_id = g.id)::bigint AS holders,
       EXISTS (SELECT 1 FROM grant_permissions gp
                WHERE gp.grant_id = g.id
                  AND gp.permission = 'serviceRequests.assign') AS had_assign
  FROM grants g
 WHERE g.is_system;

CREATE TEMP TABLE it_holders_assign ON COMMIT DROP AS
SELECT ug.user_id, u.auth_version
  FROM user_grants ug
  JOIN grants g ON g.id = ug.grant_id
  JOIN users u ON u.id = ug.user_id
 WHERE g.code = 'office_equipment_it_approver'
   AND g.is_system;

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 1. The removal and the session refresh, in one statement so the refresh happens exactly when the
--    row goes. The set is found by its code: codes are stable forever, and the catalog migrations,
--    the action journal and the grant register find a set by it.

WITH removed AS (
  DELETE FROM grant_permissions gp
   USING grants g
   WHERE gp.grant_id = g.id
     AND g.code = 'office_equipment_it_approver'
     AND g.is_system
     AND gp.permission = 'serviceRequests.assign'
  RETURNING gp.grant_id
)
UPDATE users u
   SET auth_version = u.auth_version + 1
 WHERE EXISTS (SELECT 1 FROM removed)
   AND u.id IN (SELECT user_id FROM it_holders_assign);

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 2. The description: a paragraph for the administrator, read on the catalog screen next to the
--    name. It explains the WORK, not the list of rights (the list is on the same screen). It differs
--    from the text of migration 0269 in the first two sentences: the set no longer looks at the
--    whole module and no longer distributes.

UPDATE grants
   SET description = 'Ведёт свои заявки модуля «Орг.техника»: видит и разбирает только те, что '
                     'назначены ему лично или заведены им самим, откладывает и отменяет их. '
                     'Исполнителей не назначает и не переназначает — это делают «Ведение» и '
                     'администратор. '
                     'Видит суммы этих заявок: счёт и акт, сумму ремонта в истории обслуживания '
                     'аппарата. Заводит заявку без аппарата — на работу, у которой предмета в '
                     'справочнике нет вовсе. Ходов '
                     'исполнителя и документов в наборе НЕТ: их открывает отдельный набор '
                     '«Оргтехника: исполнитель», и системному администратору выдают оба сразу.',
       updated_at = now()
 WHERE code = 'office_equipment_it_approver'
   AND is_system;

-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- 3. The guard: the state after the edit against the snapshot and against the intent.
--
-- The catalog guard test compares the catalog with the contracts, but it lives in the repository,
-- and this block lives in the roll-out: the release operator sees a divergence at once, not after
-- the next test run. It is counted AFTER the edit, so a second run passes it as the first.

DO $$
DECLARE trouble text;
BEGIN
  SELECT string_agg(msg, '; ')
    INTO trouble
    FROM (
      SELECT 'the system set office_equipment_it_approver is missing — nothing to take the right from'
              AS msg
       WHERE NOT EXISTS (SELECT 1 FROM grants WHERE code = 'office_equipment_it_approver' AND is_system)
      UNION ALL
      -- The right is out of the IT set after the step.
      SELECT 'the right serviceRequests.assign is still in office_equipment_it_approver — the delete did not take'
        FROM grants g
        JOIN grant_permissions gp ON gp.grant_id = g.id
       WHERE g.code = 'office_equipment_it_approver'
         AND g.is_system
         AND gp.permission = 'serviceRequests.assign'
      UNION ALL
      -- «Ведение» keeps the right: the decision moves the distribution to it, it does not remove it.
      SELECT 'the right serviceRequests.assign is not in office_equipment_operator — the distribution has no owner left'
       WHERE EXISTS (SELECT 1 FROM grants WHERE code = 'office_equipment_operator' AND is_system)
         AND NOT EXISTS (
           SELECT 1
             FROM grants g
             JOIN grant_permissions gp ON gp.grant_id = g.id
            WHERE g.code = 'office_equipment_operator'
              AND gp.permission = 'serviceRequests.assign')
      UNION ALL
      -- The composition shrank by one right, or by none if it was gone already — never by more, and
      -- no other system set changed at all.
      SELECT format('the set "%s" had %s rights and has %s: the migration removes one right, not %s',
                    s.code, s.rights, now_rights.n, s.rights - now_rights.n)
        FROM grant_snapshot_it_assign s
        CROSS JOIN LATERAL (
          SELECT count(*)::bigint AS n
            FROM grant_permissions gp
            JOIN grants g ON g.id = gp.grant_id
           WHERE g.code = s.code
        ) now_rights
       WHERE now_rights.n <> s.rights
         AND NOT (s.code = 'office_equipment_it_approver'
                  AND s.had_assign
                  AND now_rights.n = s.rights - 1)
      UNION ALL
      -- The grants are untouched: the number of holders of every system set is the snapshot's.
      SELECT format('the set "%s" had %s holders and has %s: the composition is edited, not the grants',
                    s.code, s.holders, now_holders.n)
        FROM grant_snapshot_it_assign s
        CROSS JOIN LATERAL (
          SELECT count(*)::bigint AS n
            FROM user_grants ug
            JOIN grants g ON g.id = ug.grant_id
           WHERE g.code = s.code
        ) now_holders
       WHERE now_holders.n <> s.holders
      UNION ALL
      -- Every holder of the IT set got a new session version when the row was removed. "At least
      -- once", never "exactly once": a login or a logout-all of the same minute may raise it too.
      SELECT format('the holder %s of office_equipment_it_approver was not logged out of old sessions: auth_version stays %s',
                    h.user_id, h.auth_version)
        FROM it_holders_assign h
        JOIN users u ON u.id = h.user_id
       WHERE (SELECT had_assign FROM grant_snapshot_it_assign WHERE code = 'office_equipment_it_approver')
         AND u.auth_version <= h.auth_version
    ) AS bad;
  IF trouble IS NOT NULL THEN
    RAISE EXCEPTION 'The right serviceRequests.assign is not taken off the IT set as declared — %', trouble;
  END IF;
END $$;
