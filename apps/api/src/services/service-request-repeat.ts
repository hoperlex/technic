import { and, eq, gte, isNotNull, isNull, lte, ne, sql, type SQL } from 'drizzle-orm';
import { alias, type PgColumn } from 'drizzle-orm/pg-core';
import {
  SERVICE_REQUEST_REPEAT_EXCLUDED_STATUS,
  SERVICE_REQUEST_REPEAT_WINDOW_DISABLED,
  serviceRequestRepeatApplies,
  type ServiceRequestRepeatDto,
  type ServiceRequestStatus,
} from '@technic/contracts';
import { config } from '../config';
import { db } from '../db/client';
import { serviceRequests } from '../db/schema';
import type { Principal } from '../auth/principal';
import { serviceRequestVisibilityWhere } from '../lib/access';

// ── "Other requests on the same unit within the window" (ADR 0259; it changes ADR 0170) ─────────
//
// THE ONE PLACE WHERE THE SQL SEMANTICS OF THE RULE LIVE, and it has four consumers: a list row
// (a batch count per page), the request card (the same count for one row), the list filter
// `repeat=true` (a condition in `WHERE`) and the neighbours link `repeatFor` (a selection of the
// very same `P`). Spread the rule over four places and the mark would promise one thing while the
// link shows another — a divergence the plan counts as a failed acceptance (K3 of ADR 0170).
//
// SEMANTICS ARE IN CONTRACTS, SQL IS HERE: the excluded status, the default window and the meaning
// of a zero window are declared in `packages/contracts/src/service-requests.ts`, because the
// portal and the tests ask about them; drizzle with the DB schema is not dragged into the shared
// package for them.
//
// THE RULE IS SYMMETRIC, and that is the whole difference from the first version. Request `R` has
// neighbours `P`: another request on the SAME unit, of ANY kind, live (not archived) and not
// cancelled, visible to the reader, with `|P.created_at − R.created_at| <= W`. Filed before or
// after — it does not matter, so both requests of a pair and every request of a cluster carry the
// mark. `R` itself is marked only while it is neither cancelled nor archived: a cancelled duplicate
// is the act of cleaning up and must not light up for it.
//
// WHAT IS NOT HERE AND WILL NOT BE: a comparison of descriptions. The mark answers "there are other
// requests on this unit around this date", not "the same thing broke", and every caption in the
// portal has to say exactly that. The mark starts nothing (ADR 0170 decision 8): no urgency, no
// mail, no escalation — a wrong mark must not change somebody else's work.

/**
 * Alias of the neighbour request. A request is joined to itself, and without it the condition "the
 * same unit" would compare a column with itself.
 *
 * The name is long and carries the feature prefix on purpose: this alias lands in somebody else's
 * query — a correlated `EXISTS` embedded in the list selection, where `office_equipment` and the
 * dictionary joins live next to it. A short `p` or `r` would one day collide with a neighbour.
 */
const PREV = alias(serviceRequests, 'sr_repeat_prev');

/**
 * Request `R` itself where it has to be fetched separately: the batch count joins it by id, the
 * neighbours link reads its columns with a subquery (`subjectColumn`).
 *
 * Both for one reason: the unit and the filing date are taken as DB columns, not as values that
 * travelled through JS, where `timestamptz` loses its microseconds and the consumers of the rule
 * would part on the window border.
 */
const CUR = alias(serviceRequests, 'sr_repeat_cur');

/** The neighbour table: an alias (list, card) or the table itself (`repeatFor`). */
type RepeatPrevTable = typeof serviceRequests | typeof PREV;

/**
 * Request `R`, for which neighbours are looked up — as much of it as the rule needs.
 *
 * The unit, the status and the archive mark: they decide whether the rule APPLIES, and that is
 * computed in JS before any SQL. The kind of the request is not here — it is no condition any more.
 *
 * THE FILING DATE IS NOT IN THE SUBJECT, although the window is counted from it: all three queries
 * read it as a column by id, through a join or a subquery (`subjectColumn`). A field next to them
 * that no query reads would be a silent trap — a forged date in it would not move the window by a
 * microsecond, and one day somebody would rely on that.
 */
export interface ServiceRequestRepeatSubject {
  id: string;
  officeEquipmentId: string | null;
  status: ServiceRequestStatus;
  deletedAt: Date | null;
}

/**
 * The sides of the comparison in SQL: three expressions of request `R`. Expressions rather than
 * values, because `R` comes from three different places — from a join on a `VALUES` row (batch
 * count), from the columns of the outer query (the `repeat=true` filter) and from a subquery by id
 * (the neighbours link) — and the condition has to stay one.
 */
interface RepeatSubjectSql {
  id: SQL;
  equipmentId: SQL;
  createdAt: SQL;
}

/**
 * A column of request `R` read FROM THE DATABASE where `R` itself is not in the query — a scalar
 * subquery by its id.
 *
 * The neighbours link is built like that: its main table is the `P` rows themselves, there is
 * nothing to join `R` with, and substituting the filing date from JS is wrong — a `Date` ends at a
 * millisecond, both window borders would slide down by the microsecond tail exactly where the mark
 * and the filter read the same date as a column.
 *
 * The subquery is NOT correlated — it looks at no column of the outer query — so the planner
 * evaluates it once per query and the drizzle correlated-subquery trap does not reach it. No row
 * with that id means the columns come back `NULL`, the conditions turn into unknown and the answer
 * is empty: a vanished request is not given neighbours.
 */
function subjectColumn(id: string, column: PgColumn): SQL {
  return sql`(SELECT ${column} FROM ${serviceRequests} ${CUR} WHERE ${CUR.id} = ${id}::uuid)`;
}

/** The window from the setting, unless the caller names its own (tests do — they need borders). */
function windowOrConfig(windowDays: number | undefined): number {
  return windowDays ?? config.serviceRequests.repeatWindowDays;
}

/**
 * The literal `'cancelled'` of the excluded status — spelled into the text, not passed as a
 * parameter, because of the partial index. A partial index covers a query only when the planner can
 * PROVE that the query's condition implies the index predicate (`status <> 'cancelled'`). With a
 * bind parameter that proof exists only in a custom plan; a generic plan (the driver may switch to
 * it after five executions) cannot constant-fold it and would silently read the whole table. The
 * value is a constant of contracts, not user input, so the text is safe.
 */
const EXCLUDED_STATUS_LITERAL = sql.raw(`'${SERVICE_REQUEST_REPEAT_EXCLUDED_STATUS}'`);

/**
 * THE WHOLE RULE — what makes `P` a neighbour of `R`, six conditions and no text:
 *
 * 1. the same unit;
 * 2. `P` is not `R` itself;
 * 3. `P` is not archived;
 * 4. `P` is not cancelled (its kind and its other statuses do not matter);
 * 5. `P.created_at` lies in `[R.created_at − W; R.created_at + W]`, both borders included;
 * 6. `P` is VISIBLE TO THE READER.
 *
 * THE DATE OF THE WINDOW IS `created_at`, ON BOTH SIDES. "The date the request was filed" is the one
 * date every request has and nobody rewrites: `status_changed_at` moves with every transition, and
 * a window built on it would drift while a request is worked. Unlike the first version the window
 * is two-sided, so neighbours filed after `R` count too, and both requests of a pair are marked.
 *
 * BOTH BORDERS ARE INCLUDED AND THE INTERVAL IS BY TIMESTAMP, NOT BY CALENDAR DATES. `W days` is a
 * SQL interval from `R.created_at`, so "exactly W days apart" is in and a microsecond further is
 * out. A comparison of dates would shift the border by the server time zone and stretch the window
 * by an incomplete day on one side.
 *
 * THE WINDOW DOES NOT SLIDE: it is tied to the `created_at` of `R` itself, not to today, so a month
 * passed without a single edit changes nothing. There is no nightly "expiry of the mark". The price
 * is named in ADR 0170: a neighbour that gets cancelled or archived later takes the mark away from
 * `R`, because the mark is computed, never stored.
 *
 * THE READER'S SCOPE IS PART OF THE RULE, NOT A POSTSCRIPT TO IT (ADR 0170 decision 5). A number
 * counted outside the viewer's scope is an oracle by itself: a requester would learn that "his" unit
 * has requests of a neighbouring department. Hence the main property of the mark: the number equals
 * what the person will see behind the link. `undefined` from the predicate means "nothing to narrow
 * by" (the administrator, a cross-cutting scope of a set), and `and` swallows it legitimately.
 */
function repeatMatchWhere(
  p: Principal,
  prev: RepeatPrevTable,
  r: RepeatSubjectSql,
  windowDays: number,
): SQL {
  // The window is multiplied by a one-day interval rather than subtracted in days from a date, and
  // goes in as a PARAMETER rather than as text: the value comes from the environment, and a text
  // concatenation would one day accept a non-number from it.
  const reach = sql`(${windowDays}::integer * interval '1 day')`;
  return and(
    eq(prev.officeEquipmentId, r.equipmentId),
    ne(prev.id, r.id),
    isNull(prev.deletedAt),
    sql`${prev.status} <> ${EXCLUDED_STATUS_LITERAL}`,
    gte(prev.createdAt, sql`${r.createdAt} - ${reach}`),
    lte(prev.createdAt, sql`${r.createdAt} + ${reach}`),
    serviceRequestVisibilityWhere(p, {
      id: prev.id,
      objectId: prev.equipmentObjectId,
      customerDepartmentId: prev.customerDepartmentId,
      equipmentDepartmentId: prev.equipmentDepartmentId,
      serviceCounterpartyId: prev.serviceCounterpartyId,
      // The author is the sixth column of the predicate (the free scope of work plan, R3): with the
      // switch on, an executor profile sees the requests it filed itself, and an alias takes it
      // the same way as the other five.
      createdBy: prev.createdBy,
    }),
  )!;
}

/** An aggregate row: drizzle wants an index signature from the result type. */
interface RepeatCountRow extends Record<string, unknown> {
  id: string;
  cnt: number;
  last_at: Date | string | null;
}

/** `max(created_at)` arrives from the driver as a date; a string happens with non-standard parsers. */
function isoOrNull(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * THE MARK FOR A WHOLE PAGE — ONE QUERY, HOWEVER MANY ROWS THE PAGE HAS (ADR 0170 decisions 3, K5).
 *
 * NOT A GROUP BY UNIT BUT A LATERAL JOIN, and it is not a matter of taste. The window is counted
 * from the `created_at` of the CURRENT request, and fifty rows of a page have fifty different ones.
 * Grouped by unit we would count one number per unit and hand it to a request filed a year ago.
 * So the query takes the page as a list of ids and counts each request in ITS OWN window.
 *
 * NOT A CORRELATED FIELD IN THE SELECT LIST of the list query (finding N6): in a single-table query
 * drizzle silently returns something other than what is written — a known trap of the project
 * (`office-equipment-sql-correlation.test.ts`). A batch query by the ids of the page is the same
 * road that executors, warranties and audiences already take in the module.
 *
 * `LEFT JOIN LATERAL (…) … ON true` is the device of the ticket recognition audit
 * (`services/ticket-audit.ts`), not an invention for one mark. The join is LEFT, so a row without a
 * single match does not vanish but gets an honest `count = 0`.
 *
 * WITH THE WINDOW OFF THE DATABASE IS NOT TOUCHED AT ALL: an empty map means "no mark on any row",
 * and the DTO gets no `repeat` field. The same comes back when the page has no applicable request —
 * all cancelled, or all without a unit.
 */
export async function serviceRequestRepeatByRequest(
  p: Principal,
  rows: readonly ServiceRequestRepeatSubject[],
  windowDays?: number,
): Promise<Map<string, ServiceRequestRepeatDto>> {
  const window = windowOrConfig(windowDays);
  const result = new Map<string, ServiceRequestRepeatDto>();
  if (window <= SERVICE_REQUEST_REPEAT_WINDOW_DISABLED) return result;

  // The requests to which the mark applies at all (unit, not cancelled, not archived) — by the same
  // rule the portal reads it. The rest take no place in `VALUES`: a row-placeholder would cost a
  // lateral join, and the rule should read in words rather than be derived from the properties of
  // `NULL`.
  const subjects = rows.filter((row) => serviceRequestRepeatApplies(row, window));
  if (subjects.length === 0) return result;

  /*
   * ONLY IDS GO INTO `VALUES`, while the unit and the filing date are read by the query as columns
   * of the request itself — by a join on that id.
   *
   * WHY NOT VALUES FROM JS, AS IT WAS. `timestamptz` keeps microseconds, a JS `Date` ends at a
   * millisecond: a filing date passed as an ISO string lost its tail, and both borders of the
   * window slid down by it. The list filter compared the same date as a column, with full
   * precision — and a request filed within the very millisecond in which its neighbour was filed
   * got zero in the mark and appeared in the filtered list at once. Exactly the divergence the rule
   * is gathered into one builder against: the numbers must match not "almost" but exactly, and
   * rounding both sides would mean keeping the same rounding rule in two places as well.
   *
   * The cast is set in EVERY row, not in the first: a parameter without it would arrive `unknown`,
   * and `uuid = unknown` would be resolved by implicit casting rules rather than by our intent.
   */
  const values = sql.join(
    subjects.map((row) => sql`(${row.id}::uuid)`),
    sql`, `,
  );
  const match = repeatMatchWhere(
    p,
    PREV,
    {
      id: sql`${CUR.id}`,
      equipmentId: sql`${CUR.officeEquipmentId}`,
      createdAt: sql`${CUR.createdAt}`,
    },
    window,
  );

  const counted = await db.execute<RepeatCountRow>(sql`
    SELECT v.id::text AS id,
           count(m.id)::int AS cnt,
           max(m.created_at) AS last_at
      FROM (VALUES ${values}) AS v(id)
      JOIN ${serviceRequests} ${CUR} ON ${CUR.id} = v.id
      LEFT JOIN LATERAL (
        SELECT ${PREV.id} AS id, ${PREV.createdAt} AS created_at
          FROM ${serviceRequests} ${PREV}
         WHERE ${match}
      ) m ON true
     GROUP BY v.id
  `);

  for (const row of counted.rows) {
    result.set(row.id, {
      count: Number(row.cnt),
      windowDays: window,
      lastAt: isoOrNull(row.last_at),
    });
  }
  /*
   * A row for which the aggregate did not come back gets an honest zero instead of staying without
   * the mark: "counted, no neighbours" and "the mark does not apply to the row" are different
   * answers, and substituting the second for the first would switch off the list filter in the
   * portal for no reason. `GROUP BY` over `VALUES` leaves no such rows — this branch is not a
   * safety net against an error but a statement about the shape of the answer: every applicable row
   * has a mark.
   */
  for (const row of subjects) {
    if (!result.has(row.id)) {
      result.set(row.id, { count: 0, windowDays: window, lastAt: null });
    }
  }
  return result;
}

/**
 * The mark of one request — the card. By the same query with a single id in `VALUES`, not a second
 * rule "for one row": should they differ, the card and the list row would show different numbers
 * about one request.
 *
 * `undefined` means "no mark": the window is off, the request has no unit, or it is cancelled or
 * archived.
 */
export async function serviceRequestRepeatOf(
  p: Principal,
  row: ServiceRequestRepeatSubject,
  windowDays?: number,
): Promise<ServiceRequestRepeatDto | undefined> {
  const map = await serviceRequestRepeatByRequest(p, [row], windowDays);
  return map.get(row.id);
}

/**
 * THE FILTER "HAS OTHER REQUESTS WITHIN THE WINDOW" — a condition for the `WHERE` of the list
 * selection (`repeat=true`).
 *
 * `EXISTS`, NOT A COUNT: the filter needs a fact, not a number, and `EXISTS` stops at the first
 * match. It stands in `WHERE`, not in the select list, where a correlated subquery is safe (N6) and
 * gives an ordinary query plan covered by the partial index `service_requests_repeat_idx`.
 *
 * THREE CONDITIONS ABOUT `R` ITSELF STAND OUTSIDE `EXISTS`: it has a unit, it is not cancelled and
 * it is not archived — the same three that `serviceRequestRepeatApplies` checks for a row. The
 * first follows from `NULL = NULL` inside, but is written in words so that requests without a unit
 * drop out before the lateral join rather than inside it.
 *
 * A DISABLED WINDOW GIVES AN EMPTY LIST, NOT AN ERROR: `false` in `WHERE` is the honest answer
 * "none", while a 422 on a parameter the portal remembers from a previous session (ADR 0139) would
 * mean a broken list for a person who pressed nothing today.
 *
 * THE PAGE COUNTER AND "MARK ALL AS READ" CALL THE SAME CONDITION. It does not depend on the shape
 * of the enclosing query — it needs no join — so it suits all three list queries, like
 * `hasClosingDocument` and the candidate state filter next to it.
 */
export function serviceRequestRepeatWhere(p: Principal, windowDays?: number): SQL {
  const window = windowOrConfig(windowDays);
  if (window <= SERVICE_REQUEST_REPEAT_WINDOW_DISABLED) return sql`false`;
  const match = repeatMatchWhere(
    p,
    PREV,
    {
      id: sql`${serviceRequests.id}`,
      equipmentId: sql`${serviceRequests.officeEquipmentId}`,
      createdAt: sql`${serviceRequests.createdAt}`,
    },
    window,
  );
  return and(
    isNotNull(serviceRequests.officeEquipmentId),
    sql`${serviceRequests.status} <> ${EXCLUDED_STATUS_LITERAL}`,
    isNull(serviceRequests.deletedAt),
    sql`EXISTS (SELECT 1 FROM ${serviceRequests} ${PREV} WHERE ${match})`,
  )!;
}

/**
 * THE NEIGHBOURS LINK — a condition that selects the `P` themselves for a known `R` (`repeatFor`).
 *
 * Here `P` is the MAIN table of the query, not an alias: the list shows the neighbours as its usual
 * rows, with its usual joins and sorting. The rule is the same, and that is the whole point of the
 * link: the length of all pages has to equal the `repeat.count` that the mark counted (K3) — and it
 * will only when the conditions are not six similar ones but the same six.
 *
 * The current `R` is not in the answer (condition 2), so there is nothing to subtract from the
 * counter.
 *
 * ONLY THE ID TRAVELS FROM JS TO HERE — as to the batch count. The unit and the filing date are
 * read by the query as columns of `R` itself (`subjectColumn`), and that is no decoration of
 * symmetry: a date substituted through `Date` loses microseconds, both borders of the window slide,
 * while the mark counts by the column. A request filed in the very millisecond in which its
 * neighbour was filed would then get «+1» and an empty list behind the link — the divergence of
 * exactly the class the rule is gathered into one builder against (K3).
 *
 * READING `R` BY A SUBQUERY DOES NOT ASK ABOUT THE SCOPE, AND THAT IS NOT A HOLE. The question
 * "does this reader have such a request" is asked and closed earlier — the route reads `R` under
 * the common visibility predicate and answers `404`; the subquery answers only "from which date to
 * count the window", and the reader's scope selects the `P` themselves inside the rule
 * (condition 6).
 *
 * `false` when the mark does not apply to `R`: the window is off, there is no unit, or `R` is
 * cancelled or archived. An empty list, not an error: `404` for an invisible `R` is answered by the
 * route before this point, and it is another question — "is there such a request for this reader"
 * against "what are its neighbours".
 */
export function serviceRequestRepeatNeighboursWhere(
  p: Principal,
  subject: ServiceRequestRepeatSubject,
  windowDays?: number,
): SQL {
  const window = windowOrConfig(windowDays);
  if (!serviceRequestRepeatApplies(subject, window)) return sql`false`;
  return repeatMatchWhere(
    p,
    serviceRequests,
    {
      id: sql`${subject.id}::uuid`,
      equipmentId: subjectColumn(subject.id, CUR.officeEquipmentId),
      createdAt: subjectColumn(subject.id, CUR.createdAt),
    },
    window,
  );
}
