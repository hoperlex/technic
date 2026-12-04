import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { and, count, eq, ilike, isNull, ne, or, sql } from 'drizzle-orm';
import {
  can,
  createVehicleSchema,
  type DeleteVehicleResult,
  rentalActivationBlockReason,
  updateVehicleSchema,
  updateVehicleSchemaByOwnership,
  type UpdateOwnVehicleInput,
  type UpdateRentalVehicleInput,
  type UpdateVehicleResult,
  type VehicleDto,
  vehicleListQuerySchema,
  type TypeWaybillFormCode,
} from '@technic/contracts';
import { z } from 'zod';
import { db } from '../db/client';
import {
  counterparties,
  vehicleCategories,
  vehicleKinds,
  vehicleModels,
  vehicles,
  vehicleTypes,
} from '../db/schema';
import { err } from '../lib/errors';
import { writeAudit } from '../lib/audit';
import { requirePrincipal } from '../auth/plugin';
import { ownCounterpartyOrNone, readsDirectoriesNarrowly } from '../lib/access';
import { orderByFrom, pageParams } from '../lib/pagination';
import { registerPurgeRoute } from '../services/directory-purge';
import { categorySpecsSql } from '../services/vehicle-categories';
import { releaseHitchesOfVehicle } from '../services/vehicle-trailer-hitch';

// Справочник техники (ADR 0007) с двумя ветками принадлежности (ADR 0018): собственные машины и
// предложения аренды. Ветку задаёт `ownership`, и она неизменяема — смена принадлежности означала бы
// подмену сущности: у веток не пересекается ни один содержательный реквизит.

const idParams = z.object({ id: z.string().uuid() });

const vehicleSelect = {
  id: vehicles.id,
  ownership: vehicles.ownership,
  // Вид ТС: им окно назначения отделяет «другой вид техники» — последнюю группу списка (ADR 0064).
  vehicleKindId: vehicleTypes.kindId,
  kindName: vehicleKinds.name,
  vehicleTypeId: vehicles.vehicleTypeId,
  typeName: vehicleTypes.name,
  // Бланк типа и ТТХ категории — ими окно назначения объясняет замену заказанной техники
  // (ADR 0059): что машина крупнее заказанной и что лист выпишется по другой форме.
  waybillFormCode: vehicleTypes.waybillFormCode,
  vehicleCategoryId: vehicles.vehicleCategoryId,
  categoryName: vehicleCategories.name,
  categorySpecs: categorySpecsSql(vehicles.vehicleCategoryId).as('category_specs'),
  vehicleModelId: vehicles.vehicleModelId,
  modelName: vehicleModels.name,
  registrationNumber: vehicles.registrationNumber,
  passportNumber: vehicles.passportNumber,
  lessorId: vehicles.lessorId,
  lessorName: counterparties.name,
  lessorIsActive: vehicles.lessorIsActive,
  deactivatedWithLessor: vehicles.deactivatedWithLessor,
  description: vehicles.description,
  pricePerHour: vehicles.pricePerHour,
  pricePerShift: vehicles.pricePerShift,
  shiftHours: vehicles.shiftHours,
  status: vehicles.status,
  note: vehicles.note,
  createdAt: vehicles.createdAt,
  updatedAt: vehicles.updatedAt,
  deletedAt: vehicles.deletedAt,
};

function baseQuery() {
  return (
    db
      .select(vehicleSelect)
      .from(vehicles)
      .innerJoin(vehicleTypes, eq(vehicles.vehicleTypeId, vehicleTypes.id))
      .innerJoin(vehicleKinds, eq(vehicleTypes.kindId, vehicleKinds.id))
      // Марка/модель, категория и арендодатель опциональны — каждая по своей причине.
      .leftJoin(vehicleModels, eq(vehicles.vehicleModelId, vehicleModels.id))
      .leftJoin(vehicleCategories, eq(vehicles.vehicleCategoryId, vehicleCategories.id))
      .leftJoin(counterparties, eq(vehicles.lessorId, counterparties.id))
  );
}

type VehicleRow = Awaited<ReturnType<typeof baseQuery>>[number];

function toDto(r: VehicleRow): VehicleDto {
  return {
    id: r.id,
    ownership: r.ownership,
    vehicleKindId: r.vehicleKindId,
    kindName: r.kindName,
    vehicleTypeId: r.vehicleTypeId,
    typeName: r.typeName,
    waybillFormCode: r.waybillFormCode,
    vehicleCategoryId: r.vehicleCategoryId,
    categoryName: r.categoryName,
    categorySpecs: r.categorySpecs,
    vehicleModelId: r.vehicleModelId,
    modelName: r.modelName,
    registrationNumber: r.registrationNumber,
    passportNumber: r.passportNumber,
    lessorId: r.lessorId,
    lessorName: r.lessorName,
    lessorIsActive: r.lessorIsActive,
    deactivatedWithLessor: r.deactivatedWithLessor,
    description: r.description,
    pricePerHour: r.pricePerHour == null ? null : Number(r.pricePerHour),
    pricePerShift: r.pricePerShift == null ? null : Number(r.pricePerShift),
    shiftHours: r.shiftHours == null ? null : Number(r.shiftHours),
    status: r.status,
    note: r.note,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    deletedAt: r.deletedAt ? r.deletedAt.toISOString() : null,
  };
}

/** Пустая/пробельная строка → NULL (CHECK not-blank в БД и корректный поиск/уникальность). */
const blank = (v: string | null | undefined): string | null => (v && v.trim() ? v.trim() : null);

/** numeric(12,2) принимает строку; null остаётся null. */
const money = (v: number | null | undefined): string | null => (v == null ? null : v.toFixed(2));

async function getById(id: string): Promise<VehicleDto | null> {
  const [row] = await baseQuery().where(eq(vehicles.id, id));
  return row ? toDto(row) : null;
}

/**
 * Тип существует — и каким бланком он выписывается.
 *
 * Бланк возвращается не ради проверки: у «формы № 3» граф прицепа нет вовсе (ADR 0071), и перевод
 * машины на такой тип снимает её привязки (план `docs/vehicle-trailers-plan.md`, §4.2.3). Читается
 * тем же запросом, которым тип и так проверяется на существование, — второй за тем же ответом
 * ходил бы зря.
 */
async function assertTypeExists(typeId: string): Promise<TypeWaybillFormCode> {
  const [t] = await db
    .select({ id: vehicleTypes.id, waybillFormCode: vehicleTypes.waybillFormCode })
    .from(vehicleTypes)
    .where(eq(vehicleTypes.id, typeId));
  if (!t) throw err.badRequest('Тип ТС не найден');
  return t.waybillFormCode;
}

async function assertModelMatchesType(modelId: string, typeId: string): Promise<void> {
  const [m] = await db
    .select({ id: vehicleModels.id })
    .from(vehicleModels)
    .where(and(eq(vehicleModels.id, modelId), eq(vehicleModels.vehicleTypeId, typeId)));
  if (!m) throw err.badRequest('Марка/модель не относится к выбранному типу');
}

/**
 * Категория должна принадлежать выбранному типу (это же держит составной FK) и быть активной:
 * неактивная категория остаётся у заведённых записей, но новой её выбрать нельзя.
 */
async function assertCategoryMatchesType(categoryId: string, typeId: string): Promise<void> {
  const [c] = await db
    .select({ id: vehicleCategories.id, isActive: vehicleCategories.isActive })
    .from(vehicleCategories)
    .where(and(eq(vehicleCategories.id, categoryId), eq(vehicleCategories.vehicleTypeId, typeId)));
  if (!c) throw err.badRequest('Категория не относится к выбранному типу');
  if (!c.isActive) throw err.unprocessable('Категория неактивна');
}

/** Арендодатель — живой активный контрагент роли «Арендодатель (ТС)» (ADR 0018 §9-10). */
async function assertLessorUsable(lessorId: string): Promise<void> {
  const [cp] = await db
    .select({
      type: counterparties.type,
      isActive: counterparties.isActive,
      deletedAt: counterparties.deletedAt,
    })
    .from(counterparties)
    .where(eq(counterparties.id, lessorId));
  if (!cp || cp.deletedAt) throw err.badRequest('Арендодатель не найден');
  if (cp.type !== 'vehicle_lessor') {
    throw err.badRequest(
      'Арендодателем можно указать только контрагента роли «Арендодатель (ТС)»',
      {
        lessorId: 'Нужен контрагент-арендодатель',
      },
    );
  }
  if (!cp.isActive) throw err.unprocessable('Арендодатель неактивен');
}

/**
 * Включить предложение аренды можно только у активного арендодателя (ADR 0018 §15). Формулировка
 * отказа — общая с интерфейсом, чтобы подсказка у выключенного переключателя и ответ сервера
 * говорили одно и то же.
 */
async function assertRentalActivatable(lessorId: string | null): Promise<void> {
  if (!lessorId) return;
  const [cp] = await db
    .select({ name: counterparties.name, isActive: counterparties.isActive })
    .from(counterparties)
    .where(eq(counterparties.id, lessorId));
  const reason = rentalActivationBlockReason({
    ownership: 'rental',
    lessorIsActive: cp?.isActive ?? null,
    lessorName: cp?.name ?? null,
  });
  if (reason) throw err.unprocessable(reason, { status: 'Арендодатель неактивен' });
}

async function assertRegUnique(reg: string, excludeId?: string): Promise<void> {
  const [dup] = await db
    .select({ id: vehicles.id })
    .from(vehicles)
    .where(
      and(
        // сравниваем нормализованные формы — тот же алгоритм, что в частичном уникальном индексе
        sql`${vehicles.registrationNumberNormalized} = vehicle_reg_normalize(${reg})`,
        isNull(vehicles.deletedAt),
        excludeId ? ne(vehicles.id, excludeId) : undefined,
      ),
    );
  if (dup) throw err.conflict('Техника с таким госномером уже есть');
}

/**
 * Одно предложение = (арендодатель, тип, категория, описание) — то же, что частичный уникальный
 * индекс с NULLS NOT DISTINCT. Проверяем заранее, чтобы отдать человеку понятный 409 с подсказкой,
 * а не сырую ошибку индекса.
 */
async function assertRentalOfferFree(
  lessorId: string,
  typeId: string,
  categoryId: string | null,
  description: string,
  excludeId?: string,
): Promise<void> {
  const [dup] = await db
    .select({ id: vehicles.id })
    .from(vehicles)
    .where(
      and(
        eq(vehicles.ownership, 'rental'),
        isNull(vehicles.deletedAt),
        eq(vehicles.lessorId, lessorId),
        eq(vehicles.vehicleTypeId, typeId),
        categoryId
          ? eq(vehicles.vehicleCategoryId, categoryId)
          : isNull(vehicles.vehicleCategoryId),
        eq(vehicles.description, description),
        excludeId ? ne(vehicles.id, excludeId) : undefined,
      ),
    );
  if (dup) {
    throw err.conflict(
      'У этого арендодателя уже есть такое предложение — уточните категорию или добавьте описание (например «Автокран 70 тн»)',
    );
  }
}

export default async function vehiclesRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const canWrite = app.requirePermission('directories.write');
  /*
   * The fleet list is read by the vehicle module's screens: the lessor's vehicle filter and the
   * vehicle-change window of its own request. The module's read opens it as an alternative to the
   * full directory read, and the narrow reader gets its own vehicles only (O16, Q4).
   */
  const canList = app.requireAnyPermission(['directories.read', 'vehicleRequests.read']);

  r.get(
    '/',
    { preHandler: [app.authenticate, canList], schema: { querystring: vehicleListQuerySchema } },
    async (req) => {
      const q = req.query;
      const principal = requirePrincipal(req);
      // Удалённую технику показываем тем, кто ведёт справочник: остальным она в списке
      // выбора только мешает (ADR 0021).
      const showDeleted = q.includeDeleted && can(principal, 'directories.write');
      const where = and(
        showDeleted ? undefined : isNull(vehicles.deletedAt),
        // Not a replacement of `q.lessorId`: a filter by another lessor answers an empty list.
        readsDirectoriesNarrowly(principal)
          ? eq(vehicles.lessorId, ownCounterpartyOrNone(principal))
          : undefined,
        q.ownership ? eq(vehicles.ownership, q.ownership) : undefined,
        q.vehicleTypeId ? eq(vehicles.vehicleTypeId, q.vehicleTypeId) : undefined,
        // Вся техника вида — этим спрашивает окно назначения (ADR 0059): заявку закрывают и
        // машиной соседнего типа, а вид остаётся границей замены.
        q.vehicleKindId ? eq(vehicleTypes.kindId, q.vehicleKindId) : undefined,
        q.vehicleCategoryId ? eq(vehicles.vehicleCategoryId, q.vehicleCategoryId) : undefined,
        q.lessorId ? eq(vehicles.lessorId, q.lessorId) : undefined,
        q.status ? eq(vehicles.status, q.status) : undefined,
        // Поиск покрывает опознавательные поля обеих веток: у своей — госномер и марка/модель,
        // у аренды — описание и наименование арендодателя.
        q.search
          ? or(
              sql`${vehicles.registrationNumberNormalized} ILIKE '%' || vehicle_reg_normalize(${q.search}) || '%'`,
              ilike(vehicleModels.name, `%${q.search}%`),
              ilike(vehicles.description, `%${q.search}%`),
              ilike(counterparties.name, `%${q.search}%`),
            )
          : undefined,
      );
      const sortCols = {
        ownership: vehicles.ownership,
        registrationNumber: vehicles.registrationNumberNormalized,
        typeName: vehicleTypes.name,
        categoryName: vehicleCategories.name,
        modelName: vehicleModels.name,
        lessorName: counterparties.name,
        description: vehicles.description,
        pricePerHour: vehicles.pricePerHour,
        pricePerShift: vehicles.pricePerShift,
        status: vehicles.status,
        createdAt: vehicles.createdAt,
      };
      const p = pageParams(q);
      const [rows, totalRows] = await Promise.all([
        baseQuery()
          .where(where)
          .orderBy(orderByFrom(sortCols, q.sortBy, q.sortOrder, 'createdAt'))
          .limit(p.limit)
          .offset(p.offset),
        db
          .select({ c: count() })
          .from(vehicles)
          .innerJoin(vehicleTypes, eq(vehicles.vehicleTypeId, vehicleTypes.id))
          .leftJoin(vehicleModels, eq(vehicles.vehicleModelId, vehicleModels.id))
          .leftJoin(vehicleCategories, eq(vehicles.vehicleCategoryId, vehicleCategories.id))
          .leftJoin(counterparties, eq(vehicles.lessorId, counterparties.id))
          .where(where),
      ]);
      return {
        items: rows.map(toDto),
        total: Number(totalRows[0]!.c),
        page: p.page,
        pageSize: p.pageSize,
      };
    },
  );

  r.post(
    '/',
    { preHandler: [app.authenticate, canWrite], schema: { body: createVehicleSchema } },
    async (req, reply) => {
      const b = req.body;
      await assertTypeExists(b.vehicleTypeId);
      if (b.vehicleCategoryId)
        await assertCategoryMatchesType(b.vehicleCategoryId, b.vehicleTypeId);

      const common = {
        ownership: b.ownership,
        vehicleTypeId: b.vehicleTypeId,
        vehicleCategoryId: b.vehicleCategoryId ?? null,
        status: b.status,
        note: b.note,
      };

      let values: typeof vehicles.$inferInsert;
      if (b.ownership === 'own') {
        if (b.vehicleModelId) await assertModelMatchesType(b.vehicleModelId, b.vehicleTypeId);
        const reg = blank(b.registrationNumber);
        if (reg) await assertRegUnique(reg);
        values = {
          ...common,
          vehicleModelId: b.vehicleModelId ?? null,
          registrationNumber: reg,
          passportNumber: blank(b.passportNumber),
        };
      } else {
        await assertLessorUsable(b.lessorId);
        await assertRentalOfferFree(
          b.lessorId,
          b.vehicleTypeId,
          b.vehicleCategoryId ?? null,
          b.description,
        );
        values = {
          ...common,
          lessorId: b.lessorId,
          // Служебные поля — цель составного FK; человек их не задаёт. Активность здесь всегда
          // true: неактивного арендодателя отсёк assertLessorUsable, а дальше её ведёт каскад FK.
          lessorType: 'vehicle_lessor',
          lessorIsActive: true,
          description: b.description,
          pricePerHour: money(b.pricePerHour),
          pricePerShift: money(b.pricePerShift),
          shiftHours: b.shiftHours ?? null,
        };
      }

      const [created] = await db.insert(vehicles).values(values).returning({ id: vehicles.id });
      await writeAudit({
        actorUserId: requirePrincipal(req).id,
        action: 'vehicle.create',
        entityType: 'vehicle',
        entityId: created!.id,
        metadata: { ownership: b.ownership },
      });
      reply.code(201);
      return (await getById(created!.id))!;
    },
  );

  r.patch(
    '/:id',
    {
      preHandler: [app.authenticate, canWrite],
      schema: { params: idParams, body: updateVehicleSchema },
    },
    async (req) => {
      const { id } = req.params;
      const [ex] = await db
        .select()
        .from(vehicles)
        .where(and(eq(vehicles.id, id), isNull(vehicles.deletedAt)));
      if (!ex) throw err.notFound('Техника не найдена');

      // Ветку задаёт запись, а не тело: схема союза приняла бы поля любой из веток, поэтому
      // разбираем тело ещё раз — уже схемой той принадлежности, которая у записи.
      const parsed = updateVehicleSchemaByOwnership[ex.ownership].safeParse(req.body);
      if (!parsed.success) {
        throw err.badRequest(
          ex.ownership === 'own'
            ? 'Для собственной техники недоступны поля аренды'
            : 'Для предложения аренды недоступны реквизиты машины (марка/модель, госномер, ПТС)',
        );
      }

      const typeId = parsed.data.vehicleTypeId ?? ex.vehicleTypeId;
      // Бланк спрашивается только у нового типа: за машиной с «формой № 3» прицеп закрепить нельзя
      // вовсе, поэтому у неизменившегося типа снимать нечего, и лишний запрос ответил бы на
      // вопрос, которого никто не задавал.
      const nextWaybillForm =
        parsed.data.vehicleTypeId && parsed.data.vehicleTypeId !== ex.vehicleTypeId
          ? await assertTypeExists(typeId)
          : null;
      const categoryId =
        parsed.data.vehicleCategoryId !== undefined
          ? (parsed.data.vehicleCategoryId ?? null)
          : ex.vehicleCategoryId;
      // Смена типа обнуляет категорию, если та относилась к прежнему типу: составной FK иначе
      // просто откажет, а человек не поймёт, почему.
      const nextCategoryId =
        categoryId && typeId !== ex.vehicleTypeId && parsed.data.vehicleCategoryId === undefined
          ? null
          : categoryId;
      if (nextCategoryId) await assertCategoryMatchesType(nextCategoryId, typeId);

      const set: Partial<typeof vehicles.$inferInsert> = { updatedAt: new Date() };
      // Переклассификация разрешена и у машины с историей заявок (ADR 0061): копию типа в
      // назначениях синхронизирует каскад FK, а заказ площадки остаётся неприкосновенным — он
      // держится вторым ключом и правится только через саму заявку.
      if (parsed.data.vehicleTypeId !== undefined) set.vehicleTypeId = parsed.data.vehicleTypeId;
      if (nextCategoryId !== ex.vehicleCategoryId) set.vehicleCategoryId = nextCategoryId;
      if (parsed.data.status !== undefined) set.status = parsed.data.status;
      if (parsed.data.note !== undefined) set.note = parsed.data.note;

      if (ex.ownership === 'own') {
        const b = parsed.data as UpdateOwnVehicleInput;
        const modelId = b.vehicleModelId !== undefined ? b.vehicleModelId : ex.vehicleModelId;
        if (modelId) await assertModelMatchesType(modelId, typeId);
        const reg =
          b.registrationNumber !== undefined ? blank(b.registrationNumber) : ex.registrationNumber;
        if (reg && reg !== ex.registrationNumber) await assertRegUnique(reg, id);
        if (b.vehicleModelId !== undefined) set.vehicleModelId = b.vehicleModelId ?? null;
        if (b.registrationNumber !== undefined)
          set.registrationNumber = blank(b.registrationNumber);
        if (b.passportNumber !== undefined) set.passportNumber = blank(b.passportNumber);
      } else {
        const b = parsed.data as UpdateRentalVehicleInput;
        const lessorId = b.lessorId ?? ex.lessorId!;
        if (b.lessorId && b.lessorId !== ex.lessorId) await assertLessorUsable(b.lessorId);
        const description = b.description ?? ex.description;
        const offerChanged =
          lessorId !== ex.lessorId ||
          typeId !== ex.vehicleTypeId ||
          nextCategoryId !== ex.vehicleCategoryId ||
          description !== ex.description;
        if (offerChanged) {
          await assertRentalOfferFree(lessorId, typeId, nextCategoryId, description, id);
        }
        // Хотя бы одна цена должна остаться: в PATCH это видно только со «склеенным» состоянием.
        const hour = b.pricePerHour !== undefined ? (b.pricePerHour ?? null) : ex.pricePerHour;
        const shift = b.pricePerShift !== undefined ? (b.pricePerShift ?? null) : ex.pricePerShift;
        if (hour == null && shift == null) {
          throw err.unprocessable('Укажите хотя бы одну цену — за час или за смену');
        }
        // Включить предложение можно только у активного арендодателя. Проверяем на итоговом
        // состоянии: статус мог остаться активным, а арендодатель — смениться.
        if ((b.status ?? ex.status) === 'active') await assertRentalActivatable(lessorId);
        // Любая ручная правка статуса снимает метку «выключено вместе с арендодателем»: дальше
        // это решение человека, и активация арендодателя такую позицию уже не поднимет.
        if (b.status !== undefined) set.deactivatedWithLessor = false;
        if (b.lessorId !== undefined && b.lessorId !== ex.lessorId) {
          set.lessorId = b.lessorId;
          // Активность нового арендодателя уже проверена — дальше её ведёт каскад FK.
          set.lessorIsActive = true;
          // Метка относилась к прежнему арендодателю: с новым никто не обещал вернуть позицию,
          // иначе она однажды всплыла бы активной при его активации.
          set.deactivatedWithLessor = false;
        }
        if (b.description !== undefined) set.description = b.description;
        if (b.pricePerHour !== undefined) set.pricePerHour = money(b.pricePerHour);
        if (b.pricePerShift !== undefined) set.pricePerShift = money(b.pricePerShift);
        if (b.shiftHours !== undefined) set.shiftHours = b.shiftHours ?? null;
      }

      /*
       * Смена состояния снимает привязки прицепов — сторона машины из таблицы плана §4.2.3.
       * Событий здесь два из трёх: списание и перевод на бланк «форма № 3» (третье — мягкое
       * удаление, оно в `DELETE` ниже). Снятие, а не запрет: закрепление — удобство подстановки,
       * а не учётный факт, и держать списание машины заложником у него не за что.
       *
       * Условие считается по **итоговому** состоянию, а не по «пришло ли поле»: тем же правилом
       * живёт списание на стороне прицепа (`routes/vehicle-trailers.ts`), и разойдись они — одна
       * и та же таблица §4.2.3 читалась бы в двух модулях по-разному. Повтор ничего не стоит: у
       * списанной машины привязок уже нет, и снятие вернёт ноль.
       */
      const releasesHitches =
        (parsed.data.status ?? ex.status) === 'retired' || nextWaybillForm === 'leg3';

      /*
       * Правка и снятие — одной транзакцией: врозь они дают состояние, которого §4.2.3 не
       * допускает, — списанная машина с закреплённым прицепом, — и живёт оно ровно до тех пор,
       * пока второй запрос не упадёт. Порядок внутри тот же, что у команд привязки: сначала
       * строка `vehicles` (её берёт сам `UPDATE`), затем строки прицепов.
       */
      const unhitchedTrailers = await db.transaction(async (tx) => {
        await tx.update(vehicles).set(set).where(eq(vehicles.id, id));
        return releasesHitches ? await releaseHitchesOfVehicle(tx, id) : 0;
      });
      await writeAudit({
        actorUserId: requirePrincipal(req).id,
        action: 'vehicle.update',
        entityType: 'vehicle',
        entityId: id,
        // Снятые привязки — часть той же правки, и в журнале они обязаны стоять рядом с ней:
        // иначе «прицеп перестал стоять за машиной» не объясняется ничем. Причина названа
        // отдельно — списание и перевод на «форму № 3» это разные события с одним следствием.
        metadata: unhitchedTrailers
          ? {
              ownership: ex.ownership,
              unhitchedTrailers,
              unhitchedReason: nextWaybillForm === 'leg3' ? 'waybill_form_leg3' : 'retired',
            }
          : { ownership: ex.ownership },
      });
      /*
       * Число снятых — в ответе, как обещает §7: правка, отцепившая полуприцеп, обязана сказать
       * об этом тому, кто её сделал. Списание машины идёт именно этой дверью, а не `DELETE`, —
       * промолчи она, и самый частый путь остался бы немым.
       *
       * Обёрткой `UpdateVehicleResult` (`{ vehicle, unhitchedTrailers }`), а не полем в карточке:
       * число снятых привязок — про операцию, а не про машину, и в `VehicleDto` оно читалось бы у
       * каждой строки списка, где никто ничего не снимал. Так же разведены исход и карточка у
       * `UserMutationResult` и `HitchTrailerResultDto`.
       */
      const answer: UpdateVehicleResult = { vehicle: (await getById(id))!, unhitchedTrailers };
      return answer;
    },
  );

  r.delete(
    '/:id',
    { preHandler: [app.authenticate, canWrite], schema: { params: idParams } },
    async (req) => {
      const { id } = req.params;
      /*
       * Уход в архив снимает привязки прицепов (план §4.2.3) — той же транзакцией, что и само
       * удаление. Случай опаснее списания: удалённая машина исчезает из списков совсем, и
       * оставленная привязка становится ссылкой в никуда — карточка прицепа продолжала бы
       * называть тягача, которого в портале уже нет, а подстановка в рейс (шаг 4) достала бы его
       * из архива.
       */
      const unhitchedTrailers = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(vehicles)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(vehicles.id, id), isNull(vehicles.deletedAt)))
          .returning({ id: vehicles.id });
        if (!row) throw err.notFound('Техника не найдена');
        return releaseHitchesOfVehicle(tx, id);
      });
      await writeAudit({
        actorUserId: requirePrincipal(req).id,
        action: 'vehicle.delete',
        entityType: 'vehicle',
        entityId: id,
        metadata: unhitchedTrailers ? { unhitchedTrailers } : {},
      });
      /*
       * Число снятых — в ответе, как обещает §7: человек, удаливший машину, узнаёт о втором
       * изменении в базе от того же нажатия, а не из чужой жалобы «мой полуприцеп отцепился».
       *
       * Форма объявлена в контрактах (`DeleteVehicleResult`) и стоит здесь аннотацией: пока её
       * там не было, число приезжало «лишним полем» рядом с `ok` — сервер его слал, портал о нём
       * не знал, и обещание §7 у этой двери оставалось невыполненным при верном снятии привязок.
       * Аннотация держит сервер на контракте: разойдись они — упадёт `tsc`, а не пользователь.
       */
      const answer: DeleteVehicleResult = { ok: true, unhitchedTrailers };
      return answer;
    },
  );

  // Восстановление удалённой записи — работа с архивом (ADR 0021), а не обычная правка
  // справочника: удаление могло быть осознанным решением, и отменяет его администратор.
  r.post(
    '/:id/restore',
    {
      preHandler: [app.authenticate, app.requirePermission('archive.restore')],
      schema: { params: idParams },
    },
    async (req) => {
      const { id } = req.params;
      const [ex] = await db.select().from(vehicles).where(eq(vehicles.id, id));
      if (!ex) throw err.notFound('Техника не найдена');
      if (!ex.deletedAt) return (await getById(id))!;
      // Уникальность считается только среди живых — при восстановлении сверяем заново.
      if (ex.registrationNumber) await assertRegUnique(ex.registrationNumber, id);
      // Пока запись лежала в архиве, арендодателя могли деактивировать: активное предложение
      // у неактивного арендодателя невозможно, и молча гасить статус при восстановлении нельзя.
      if (ex.ownership === 'rental' && ex.status === 'active') {
        await assertRentalActivatable(ex.lessorId);
      }
      if (ex.ownership === 'rental' && ex.lessorId) {
        await assertRentalOfferFree(
          ex.lessorId,
          ex.vehicleTypeId,
          ex.vehicleCategoryId,
          ex.description,
          id,
        );
      }
      await db
        .update(vehicles)
        // Возврат из архива — решение человека: метку «выключено вместе с арендодателем» снимаем,
        // иначе запись всплыла бы активной при следующей активации арендодателя.
        .set({ deletedAt: null, deactivatedWithLessor: false, updatedAt: new Date() })
        .where(eq(vehicles.id, id));
      await writeAudit({
        actorUserId: requirePrincipal(req).id,
        action: 'vehicle.restore',
        entityType: 'vehicle',
        entityId: id,
      });
      return (await getById(id))!;
    },
  );

  // Удаление насовсем (ADR 0060) — только из архива, вторым шагом после обычного удаления.
  // Назначения на заявки, рейсы и путевые листы держат машину внешним ключом: снести ту, что
  // уже выходила на объект, нельзя — иначе заявка потеряет, кто её выполнял.
  registerPurgeRoute(app, {
    load: async (id) => {
      const [row] = await db.select().from(vehicles).where(eq(vehicles.id, id));
      return row;
    },
    isDown: (row) => !!row.deletedAt,
    remove: async (tx, row) => {
      await tx.delete(vehicles).where(eq(vehicles.id, row.id));
    },
    notFound: 'Техника не найдена',
    stillLive: 'Техника не в архиве — сначала удалите её',
    subject: 'технику',
    audit: {
      action: 'vehicle.purge',
      entityType: 'vehicle',
      metadata: (row) => ({
        registrationNumber: row.registrationNumber,
        ownership: row.ownership,
        vehicleTypeId: row.vehicleTypeId,
      }),
    },
  });
}
