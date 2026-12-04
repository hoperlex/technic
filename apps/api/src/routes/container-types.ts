import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { and, count, eq } from 'drizzle-orm';
import {
  containerTypeListQuerySchema,
  type ContainerTypeDto,
  createContainerTypeSchema,
  updateContainerTypeSchema,
} from '@technic/contracts';
import { db } from '../db/client';
import { containerTypes, type ContainerTypeRow } from '../db/schema';
import { err } from '../lib/errors';
import { writeAudit } from '../lib/audit';
import { requirePrincipal } from '../auth/plugin';
import { orderByFrom, pageParams, searchCondition } from '../lib/pagination';
import { registerPurgeRoute } from '../services/directory-purge';

function toDto(r: ContainerTypeRow): ContainerTypeDto {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    type: r.type,
    volumeM3: r.volumeM3,
    sortOrder: r.sortOrder,
    isActive: r.isActive,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

const idParams = z.object({ id: z.string().uuid() });

export default async function containerTypesRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  /*
   * The waste module's own dictionary: the waste operator's feed filters its requests by container
   * type, so the module's read opens the list as an alternative to the full directory read (O16).
   * The rows are a public catalogue — nothing in them to shape.
   */
  const canRead = app.requireAnyPermission(['directories.read', 'wasteRequests.read']);
  const canWrite = app.requirePermission('directories.write');

  r.get(
    '/',
    {
      preHandler: [app.authenticate, canRead],
      schema: { querystring: containerTypeListQuerySchema },
    },
    async (req) => {
      const q = req.query;
      const where = and(
        q.isActive === undefined ? undefined : eq(containerTypes.isActive, q.isActive),
        q.type ? eq(containerTypes.type, q.type) : undefined,
        searchCondition(q.search, [containerTypes.code, containerTypes.name]),
      );
      const sortCols = {
        code: containerTypes.code,
        name: containerTypes.name,
        type: containerTypes.type,
        sortOrder: containerTypes.sortOrder,
        isActive: containerTypes.isActive,
      };
      const p = pageParams(q);
      const [rows, totalRows] = await Promise.all([
        db
          .select()
          .from(containerTypes)
          .where(where)
          .orderBy(orderByFrom(sortCols, q.sortBy, q.sortOrder, 'sortOrder'))
          .limit(p.limit)
          .offset(p.offset),
        db.select({ c: count() }).from(containerTypes).where(where),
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
    { preHandler: [app.authenticate, canWrite], schema: { body: createContainerTypeSchema } },
    async (req, reply) => {
      const dup = await db
        .select({ id: containerTypes.id })
        .from(containerTypes)
        .where(eq(containerTypes.code, req.body.code));
      if (dup.length > 0) throw err.conflict('Тип с таким кодом уже существует');
      const [created] = await db.insert(containerTypes).values(req.body).returning();
      await writeAudit({
        actorUserId: requirePrincipal(req).id,
        action: 'container_type.create',
        entityType: 'container_type',
        entityId: created!.id,
      });
      reply.code(201);
      return toDto(created!);
    },
  );

  r.patch(
    '/:id',
    {
      preHandler: [app.authenticate, canWrite],
      schema: { params: idParams, body: updateContainerTypeSchema },
    },
    async (req) => {
      const [updated] = await db
        .update(containerTypes)
        .set({ ...req.body, updatedAt: new Date() })
        .where(eq(containerTypes.id, req.params.id))
        .returning();
      if (!updated) throw err.notFound('Тип контейнера не найден');
      // Удаления нет: деактивация — через isActive=false (единый принцип со справочником ТС).
      const action =
        req.body.isActive === false
          ? 'container_type.deactivate'
          : req.body.isActive === true
            ? 'container_type.activate'
            : 'container_type.update';
      await writeAudit({
        actorUserId: requirePrincipal(req).id,
        action,
        entityType: 'container_type',
        entityId: req.params.id,
      });
      return toDto(updated);
    },
  );

  // Удаление насовсем (ADR 0060) — вторым шагом после деактивации: заведённый по ошибке тип иначе
  // остаётся в справочнике навсегда. Заявки и цены вывоза держат его внешним ключом.
  registerPurgeRoute(app, {
    load: async (id) => {
      const [row] = await db.select().from(containerTypes).where(eq(containerTypes.id, id));
      return row;
    },
    isDown: (row) => !row.isActive,
    remove: async (tx, row) => {
      await tx.delete(containerTypes).where(eq(containerTypes.id, row.id));
    },
    notFound: 'Тип контейнера не найден',
    stillLive: 'Тип контейнера активен — сначала деактивируйте его',
    subject: 'тип контейнера',
    audit: {
      action: 'container_type.purge',
      entityType: 'container_type',
      metadata: (row) => ({ code: row.code, name: row.name }),
    },
  });
}
