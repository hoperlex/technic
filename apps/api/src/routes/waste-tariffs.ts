import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { and, count, eq, ne } from 'drizzle-orm';
import {
  type ContainerKind,
  createWasteTariffSchema,
  isServiceWasteTypeCode,
  isServiceWasteTypeId,
  pricePerM3FromContainer,
  SNOW_COST_AT_COMPLETION_MESSAGE,
  updateWasteTariffSchema,
  validateWasteTariff,
  validateWasteTypeChoice,
  type WasteTariffDefinition,
  type WasteTariffDto,
  resolveWasteTariffQuerySchema,
  wasteTariffListQuerySchema,
} from '@technic/contracts';
import { db } from '../db/client';
import { containerTypes, counterparties, wasteTariffs, wasteTypes } from '../db/schema';
import { err } from '../lib/errors';
import { writeAudit } from '../lib/audit';
import { requirePrincipal } from '../auth/plugin';
import { readsDirectoriesNarrowly } from '../lib/access';
import { orderByFrom, pageParams } from '../lib/pagination';
import { registerPurgeRoute } from '../services/directory-purge';
import { resolveWasteTariff, resolveWasteTariffByKind } from '../services/waste-pricing';
import {
  asServiceWasteTypeRefusal,
  asWasteTypeNameConflict,
  createWasteType,
} from '../services/waste-types';

const dtoColumns = {
  id: wasteTariffs.id,
  operatorCounterpartyId: wasteTariffs.operatorCounterpartyId,
  operatorName: counterparties.name,
  wasteTypeId: wasteTariffs.wasteTypeId,
  wasteTypeName: wasteTypes.name,
  containerTypeId: wasteTariffs.containerTypeId,
  containerTypeName: containerTypes.name,
  containerVolumeM3: containerTypes.volumeM3,
  containerKind: wasteTariffs.containerKind,
  pricePerM3: wasteTariffs.pricePerM3,
  pricePerContainer: wasteTariffs.pricePerContainer,
  isPerContainer: wasteTariffs.isPerContainer,
  note: wasteTariffs.note,
  isActive: wasteTariffs.isActive,
};

/** Строка выборки `dtoColumns`: колонки типа контейнера приходят из leftJoin, поэтому nullable. */
interface DtoRow {
  id: string;
  operatorCounterpartyId: string;
  operatorName: string;
  wasteTypeId: string;
  wasteTypeName: string;
  containerTypeId: string | null;
  containerTypeName: string | null;
  containerVolumeM3: number | null;
  containerKind: ContainerKind | null;
  pricePerM3: string;
  pricePerContainer: string | null;
  isPerContainer: boolean;
  note: string;
  isActive: boolean;
}

function toDto(t: DtoRow): WasteTariffDto {
  return {
    id: t.id,
    operatorCounterpartyId: t.operatorCounterpartyId,
    operatorName: t.operatorName,
    wasteTypeId: t.wasteTypeId,
    wasteTypeName: t.wasteTypeName,
    containerTypeId: t.containerTypeId,
    containerTypeName: t.containerTypeName,
    containerVolumeM3: t.containerVolumeM3,
    containerKind: t.containerKind,
    pricePerM3: Number(t.pricePerM3),
    pricePerContainer: t.pricePerContainer == null ? null : Number(t.pricePerContainer),
    isPerContainer: t.isPerContainer,
    note: t.note,
    isActive: t.isActive,
  };
}

const idParams = z.object({ id: z.string().uuid() });

/** Позиция прайса после проверок — в том виде, в каком ложится в строку таблицы. */
interface TariffValues {
  operatorCounterpartyId: string;
  wasteTypeId: string;
  containerTypeId: string | null;
  containerKind: ContainerKind | null;
  pricePerM3: string;
  pricePerContainer: string | null;
  isPerContainer: boolean;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Читающее соединение: подходит и пул, и транзакция. */
type Reader = Pick<Tx, 'select'>;

/**
 * Проверяет позицию и выводит хранимые цены. Цену за м³ у позиции «за контейнер» считает сервер
 * из вместимости типа (ADR 0009): вводится одна цена, вторая — производная, разойтись им негде.
 * `excludeId` — id правимой позиции: она сама не считается дублем.
 */
async function prepareValues(
  conn: Reader,
  input: WasteTariffDefinition & { wasteTypeId: string; operatorCounterpartyId: string },
  excludeId?: string,
): Promise<TariffValues> {
  // Snow has no price list (S6): a tariff for the service type would let a later fallback price a
  // snow request. Refused first, so the field says why rather than which price is missing, and
  // before any query; the id is compared as a UUID, in any case. The CHECK
  // `waste_tariffs_not_service_type_check` (migration 0429) stays the backstop.
  if (isServiceWasteTypeId(input.wasteTypeId)) {
    throw err.validation({ wasteTypeId: SNOW_COST_AT_COMPLETION_MESSAGE });
  }
  const fields = validateWasteTariff(input);
  if (Object.keys(fields).length > 0) throw err.validation(fields);

  // Цена принадлежит оператору (ADR 0026). Тип контрагента проверяется здесь, а не составным FK:
  // то же решение, что и у исполнителя заявки. Неактивный оператор не запрещён — его прайс
  // правят и после отключения, а из подбора цены он выпадает сам (waste-pricing).
  const [operator] = await conn
    .select({ type: counterparties.type, deletedAt: counterparties.deletedAt })
    .from(counterparties)
    .where(eq(counterparties.id, input.operatorCounterpartyId));
  if (!operator || operator.deletedAt) {
    throw err.validation({ operatorCounterpartyId: 'Оператор не найден' });
  }
  if (operator.type !== 'operator') {
    throw err.validation({ operatorCounterpartyId: 'Нужен контрагент типа «Оператор»' });
  }

  const [wasteType] = await conn
    .select({ id: wasteTypes.id, code: wasteTypes.code })
    .from(wasteTypes)
    .where(eq(wasteTypes.id, input.wasteTypeId));
  if (!wasteType) throw err.validation({ wasteTypeId: 'Тип мусора не найден' });
  if (isServiceWasteTypeCode(wasteType.code)) {
    throw err.validation({ wasteTypeId: SNOW_COST_AT_COMPLETION_MESSAGE });
  }

  let containerVolumeM3: number | null = null;
  if (input.containerTypeId) {
    const [containerType] = await conn
      .select({ volumeM3: containerTypes.volumeM3 })
      .from(containerTypes)
      .where(eq(containerTypes.id, input.containerTypeId));
    if (!containerType) {
      throw err.validation({ containerTypeId: 'Тип машины/контейнера не найден' });
    }
    containerVolumeM3 = containerType.volumeM3;
  }

  // Дальше цены уже согласованы с режимом тарификации — это гарантирует validateWasteTariff.
  let pricePerM3: number;
  let pricePerContainer: number | null = null;
  if (input.isPerContainer) {
    // Без вместимости не вывести ни цену за м³, ни кратность объёма в заявке.
    if (containerVolumeM3 == null) {
      throw err.validation({
        containerTypeId: 'У типа не задана вместимость — цену за контейнер задать нельзя',
      });
    }
    pricePerContainer = input.pricePerContainer!;
    pricePerM3 = pricePerM3FromContainer(pricePerContainer, containerVolumeM3);
  } else {
    pricePerM3 = input.pricePerM3!;
  }

  // Пара «тип мусора × техника» разрешается у оператора однозначно, поэтому вторая его позиция
  // на ту же пару — не новая цена, а спор двух цен. Цена другого оператора на ту же пару дублем
  // не считается: это и есть прайс по операторам (ADR 0026). Частичные UNIQUE в БД ловят то же
  // самое кодом 23505 без пояснения.
  const dupWhere = and(
    eq(wasteTariffs.operatorCounterpartyId, input.operatorCounterpartyId),
    eq(wasteTariffs.wasteTypeId, input.wasteTypeId),
    input.containerTypeId
      ? eq(wasteTariffs.containerTypeId, input.containerTypeId)
      : eq(wasteTariffs.containerKind, input.containerKind!),
    excludeId ? ne(wasteTariffs.id, excludeId) : undefined,
  );
  const dup = await conn.select({ id: wasteTariffs.id }).from(wasteTariffs).where(dupWhere);
  if (dup.length > 0) {
    throw err.conflict(
      'У этого оператора тариф на такую пару уже задан — измените цену в существующей позиции',
    );
  }

  return {
    operatorCounterpartyId: input.operatorCounterpartyId,
    wasteTypeId: input.wasteTypeId,
    containerTypeId: input.containerTypeId,
    containerKind: input.containerKind,
    pricePerM3: String(pricePerM3),
    pricePerContainer: pricePerContainer == null ? null : String(pricePerContainer),
    isPerContainer: input.isPerContainer,
  };
}

async function loadDto(id: string): Promise<WasteTariffDto> {
  const [row] = await db
    .select(dtoColumns)
    .from(wasteTariffs)
    .innerJoin(wasteTypes, eq(wasteTariffs.wasteTypeId, wasteTypes.id))
    .innerJoin(counterparties, eq(wasteTariffs.operatorCounterpartyId, counterparties.id))
    .leftJoin(containerTypes, eq(wasteTariffs.containerTypeId, containerTypes.id))
    .where(eq(wasteTariffs.id, id));
  if (!row) throw err.notFound('Тариф не найден');
  return toDto(row);
}

// The waste price list (ADR 0009). Read by every internal role, not by executors (O16, Q5); run
// by the administrator and the manager (ADR 0014). A price edit does not rewrite issued amounts:
// the request keeps a snapshot of the tariff.
export default async function wasteTariffsRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const canRead = app.requirePermission('directories.read');
  const canWrite = app.requirePermission('directories.write');
  /*
   * The price lookup is also the waste operator's: its completion window prices an old request of
   * its own (no price snapshot) through this door. The module's read opens it as an alternative to
   * the full directory read; the price list below stays behind the full read (O16, Q5).
   */
  const canResolve = app.requireAnyPermission(['directories.read', 'wasteRequests.read']);

  // ── Подбор тарифа под пару «тип мусора × техника» (предпросмотр цены в форме заявки) ──
  // Объявлен до '/:id'-подобных маршрутов не случайно: статический сегмент должен матчиться первым.
  r.get(
    '/resolve',
    {
      preHandler: [app.authenticate, canResolve],
      schema: { querystring: resolveWasteTariffQuerySchema },
    },
    async (req) => {
      const { wasteTypeId, containerTypeId, containerKind, operatorCounterpartyId } = req.query;
      /*
       * The narrow reader prices only by its own operator (Q5). Without an operator the lookup
       * answers the cheapest position among all operators — someone else's price — so the
       * parameter is required of it, not defaulted.
       */
      const p = requirePrincipal(req);
      if (
        readsDirectoriesNarrowly(p) &&
        (!p.counterpartyId || operatorCounterpartyId !== p.counterpartyId)
      ) {
        throw err.forbidden('Цена доступна только по своему прайсу');
      }
      // Незаданный прайс для пары — результат подбора, а не ошибка: `tariff: null` при 200.
      // Форма по нему подсказывает «тариф не задан», а сбой запроса показывает иначе.
      // Цель подбора — либо конкретный тип, либо вид техники: вывоз мусора машину не называет
      // (ADR 0022), и цену для него даёт строка прайса на вид. Оператор задан — цена его прайса,
      // не задан — минимальная среди операторов, помеченная как «от» (ADR 0026).
      const operator = operatorCounterpartyId ?? null;
      const tariff = containerTypeId
        ? await resolveWasteTariff(wasteTypeId, containerTypeId, operator)
        : await resolveWasteTariffByKind(wasteTypeId, containerKind!, operator);
      return { tariff };
    },
  );

  // ── Список тарифов ──
  r.get(
    '/',
    {
      preHandler: [app.authenticate, canRead],
      schema: { querystring: wasteTariffListQuerySchema },
    },
    async (req) => {
      const q = req.query;
      const where = and(
        q.wasteTypeId ? eq(wasteTariffs.wasteTypeId, q.wasteTypeId) : undefined,
        q.containerTypeId ? eq(wasteTariffs.containerTypeId, q.containerTypeId) : undefined,
        q.operatorCounterpartyId
          ? eq(wasteTariffs.operatorCounterpartyId, q.operatorCounterpartyId)
          : undefined,
        q.isActive === undefined ? undefined : eq(wasteTariffs.isActive, q.isActive),
      );
      const sortCols = {
        wasteTypeName: wasteTypes.name,
        pricePerM3: wasteTariffs.pricePerM3,
        isActive: wasteTariffs.isActive,
      };
      const p = pageParams(q);
      const [rows, totalRows] = await Promise.all([
        db
          .select(dtoColumns)
          .from(wasteTariffs)
          .innerJoin(wasteTypes, eq(wasteTariffs.wasteTypeId, wasteTypes.id))
          .innerJoin(counterparties, eq(wasteTariffs.operatorCounterpartyId, counterparties.id))
          .leftJoin(containerTypes, eq(wasteTariffs.containerTypeId, containerTypes.id))
          .where(where)
          .orderBy(orderByFrom(sortCols, q.sortBy, q.sortOrder, 'wasteTypeName'))
          .limit(p.limit)
          .offset(p.offset),
        db.select({ c: count() }).from(wasteTariffs).where(where),
      ]);
      return {
        items: rows.map(toDto),
        total: Number(totalRows[0]!.c),
        page: p.page,
        pageSize: p.pageSize,
      };
    },
  );

  // ── Новая позиция прайса (и, если тип назван, сам тип мусора) ──
  // Тип и цена заводятся одной транзакцией (ADR 0017): отдельного шага «сначала тип» нет, иначе
  // брошенная на полпути форма оставляла бы тип без цены — невидимый в заявках и неправимый,
  // потому что интерфейс типа живёт в строке тарифа.
  r.post(
    '/',
    { preHandler: [app.authenticate, canWrite], schema: { body: createWasteTariffSchema } },
    async (req, reply) => {
      const b = req.body;
      const choice = validateWasteTypeChoice(b);
      if (Object.keys(choice).length > 0) throw err.validation(choice);

      const { tariff, newType } = await db
        .transaction(async (tx) => {
          const type = b.wasteTypeName ? await createWasteType(tx, b.wasteTypeName) : null;
          const values = await prepareValues(tx, {
            operatorCounterpartyId: b.operatorCounterpartyId,
            wasteTypeId: type?.id ?? b.wasteTypeId!,
            containerTypeId: b.containerTypeId ?? null,
            containerKind: b.containerKind ?? null,
            pricePerM3: b.pricePerM3 ?? null,
            pricePerContainer: b.pricePerContainer ?? null,
            isPerContainer: b.isPerContainer,
          });
          const [created] = await tx
            .insert(wasteTariffs)
            .values({ ...values, note: b.note, isActive: b.isActive })
            .returning();
          return { tariff: created!, newType: type };
        })
        .catch((e: unknown) => {
          throw asServiceWasteTypeRefusal(
            asWasteTypeNameConflict(e, 'wasteTypeName'),
            b.wasteTypeName ? 'wasteTypeName' : 'wasteTypeId',
          );
        });

      const actorUserId = requirePrincipal(req).id;
      if (newType) {
        await writeAudit({
          actorUserId,
          action: 'waste_type.create',
          entityType: 'waste_type',
          entityId: newType.id,
          metadata: { code: newType.code, name: newType.name, tariffId: tariff.id },
        });
      }
      await writeAudit({
        actorUserId,
        action: 'waste_tariff.create',
        entityType: 'waste_tariff',
        entityId: tariff.id,
        metadata: {
          operatorCounterpartyId: tariff.operatorCounterpartyId,
          wasteTypeId: tariff.wasteTypeId,
          containerTypeId: tariff.containerTypeId,
          containerKind: tariff.containerKind,
          pricePerM3: tariff.pricePerM3,
          pricePerContainer: tariff.pricePerContainer,
          isPerContainer: tariff.isPerContainer,
        },
      });
      reply.code(201);
      return loadDto(tariff.id);
    },
  );

  // ── Правка позиции ──
  r.patch(
    '/:id',
    {
      preHandler: [app.authenticate, canWrite],
      schema: { params: idParams, body: updateWasteTariffSchema },
    },
    async (req) => {
      const b = req.body;
      const [current] = await db
        .select()
        .from(wasteTariffs)
        .where(eq(wasteTariffs.id, req.params.id));
      if (!current) throw err.notFound('Тариф не найден');

      // Патч накладывается на сохранённую позицию, и проверяется результат целиком: инварианты
      // прайса кросс-полевые, по отдельным полям их не проверить.
      const isPerContainer = b.isPerContainer ?? current.isPerContainer;
      const values = await prepareValues(
        db,
        {
          operatorCounterpartyId: b.operatorCounterpartyId ?? current.operatorCounterpartyId,
          wasteTypeId: b.wasteTypeId ?? current.wasteTypeId,
          containerTypeId:
            b.containerTypeId === undefined ? current.containerTypeId : (b.containerTypeId ?? null),
          containerKind:
            b.containerKind === undefined ? current.containerKind : (b.containerKind ?? null),
          pricePerM3:
            b.pricePerM3 === undefined ? Number(current.pricePerM3) : (b.pricePerM3 ?? null),
          pricePerContainer:
            b.pricePerContainer === undefined
              ? current.pricePerContainer == null
                ? null
                : Number(current.pricePerContainer)
              : (b.pricePerContainer ?? null),
          isPerContainer,
        },
        current.id,
      );

      const [updated] = await db
        .update(wasteTariffs)
        .set({
          ...values,
          ...(b.note === undefined ? {} : { note: b.note }),
          ...(b.isActive === undefined ? {} : { isActive: b.isActive }),
          updatedAt: new Date(),
        })
        .where(eq(wasteTariffs.id, current.id))
        .returning()
        .catch((e: unknown) => {
          throw asServiceWasteTypeRefusal(e, 'wasteTypeId');
        });

      const action =
        b.isActive === false
          ? 'waste_tariff.deactivate'
          : b.isActive === true
            ? 'waste_tariff.activate'
            : 'waste_tariff.update';
      // История цен ведётся аудитом: снимок «было → стало» — единственный след правки прайса.
      await writeAudit({
        actorUserId: requirePrincipal(req).id,
        action,
        entityType: 'waste_tariff',
        entityId: current.id,
        metadata: {
          before: {
            operatorCounterpartyId: current.operatorCounterpartyId,
            pricePerM3: current.pricePerM3,
            pricePerContainer: current.pricePerContainer,
            isPerContainer: current.isPerContainer,
            isActive: current.isActive,
          },
          after: {
            operatorCounterpartyId: updated!.operatorCounterpartyId,
            pricePerM3: updated!.pricePerM3,
            pricePerContainer: updated!.pricePerContainer,
            isPerContainer: updated!.isPerContainer,
            isActive: updated!.isActive,
          },
        },
      });
      return loadDto(current.id);
    },
  );

  // Удаление насовсем (ADR 0060). У заявок цена лежит снимком, но ссылка на позицию прайса в них
  // остаётся — использованную цену БД удалить не даст, и это правильно: иначе заявка потеряла бы
  // основание своей суммы.
  registerPurgeRoute(app, {
    load: async (id) => {
      const [row] = await db.select().from(wasteTariffs).where(eq(wasteTariffs.id, id));
      return row;
    },
    isDown: (row) => !row.isActive,
    remove: async (tx, row) => {
      await tx.delete(wasteTariffs).where(eq(wasteTariffs.id, row.id));
    },
    notFound: 'Тариф не найден',
    stillLive: 'Цена действует — сначала отключите её',
    subject: 'цену',
    audit: {
      action: 'waste_tariff.purge',
      entityType: 'waste_tariff',
      metadata: (row) => ({
        operatorCounterpartyId: row.operatorCounterpartyId,
        wasteTypeId: row.wasteTypeId,
        containerTypeId: row.containerTypeId,
        containerKind: row.containerKind,
        pricePerM3: row.pricePerM3,
      }),
    },
  });
}
