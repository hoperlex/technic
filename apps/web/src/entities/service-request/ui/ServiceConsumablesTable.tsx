import { Table, Tag, Typography, type TableColumnsType } from 'antd';
import type { ServiceRequestConsumableDto } from '@technic/contracts';

/**
 * Строки расходников на чтение (Н9, Р10): что просили, что выдали и почему разошлось.
 *
 * Три величины рядом, а не «выдано вместо просили»: спор по заявке начинается с вопроса «а
 * сколько заказывали», и подменённое запрошенное количество на него уже не отвечает. У закрытой
 * заявки таблица та же — правится факт только до «Закрыта» (Р6), но читается всегда.
 *
 * Реквизиты позиции приходят живыми, а не снимком (в отличие от реквизитов техники): строка
 * ссылается на карточку справочника, и переименование позиции обязано читаться в заявке новым
 * именем — склад это действующий перечень, а не история заявки.
 *
 * ЧИТАЕТСЯ БЕЗ ОБЪЯСНЕНИЙ (план `docs/office-equipment-card-and-list-cleanup-plan.md`, Р14).
 * Заголовки — вопросами («Сколько просили», «Сколько выдали»), а не именами реквизитов: таблицу
 * читает заказчик, которому привезут, а не тот, кто заводил колонку. Пустой состав отвечает
 * словами, а колонки факта появляются по факту — почему именно так, сказано у каждой ниже.
 */
export function ServiceConsumablesTable({
  lines,
}: {
  lines: readonly ServiceRequestConsumableDto[];
}) {
  /*
   * An empty composition answers in words, not with an empty antd table (R14): «Нет данных» under a
   * header of four columns reads as a breakage. Since ADR 0257 (section 3) the composition is
   * read-only and nobody fills it in later, so the line says that nothing was entered — it no
   * longer promises that the executor will.
   */
  if (lines.length === 0) {
    return (
      <Typography.Text type="secondary">
        Состав не собран: позиции в заявку не вносились
      </Typography.Text>
    );
  }

  /*
   * ЕСТЬ ЛИ ПО ЗАЯВКЕ ХОТЬ ОДНА ОТМЕТКА О ВЫДАЧЕ — и от этого зависит, показывать ли две колонки
   * факта (Р14). До выезда исполнителя они во всех строках говорят «не отмечено» и «—»: половина
   * ширины таблицы занята сообщением «здесь пока ничего нет», которое человек и так видит.
   *
   * ИСЧЕЗАЕТ ПУСТАЯ КОЛОНКА, А НЕ РАЗЛИЧИЕ. «Нет отметки» (`null`) и «выдали ноль» — разные
   * состояния: первое ждёт исполнителя, второе — законченная работа («съездили, тонер оказался
   * цел», В9б). Различие держит `render` колонки, и оно остаётся: у частично закрытой заявки
   * колонка уже показана, и строки без отметки честно говорят «не отмечено». Спрячь мы колонку по
   * «все строки выданы», и наполовину отмеченный состав выглядел бы полностью отмеченным — цена
   * ошибки тут не в вёрстке, а в списании со склада, которого не было.
   *
   * Отвергнуто «показывать колонки всегда и рисовать прочерки»: это нынешнее поведение, с него и
   * начался пункт 4 заказчика. Отвергнуто и «прятать по статусу заявки» — статус про цикл, а
   * отметка про склад: правку факта разрешают до «Закрыта», и статус ответил бы не на тот вопрос.
   */
  const factShown = lines.some((line) => line.issuedQuantity !== null);

  const columns: TableColumnsType<ServiceRequestConsumableDto> = [
    {
      key: 'name',
      title: 'Позиция',
      dataIndex: 'name',
      render: (_v, line) => (
        <span>
          {line.name}
          {/* Цвет — свойство позиции (Р9): у цветной серии по позиции на цвет, со своим кодом и
              своим остатком, и различать их в таблице приходится глазами. */}
          {line.color && (
            <Tag style={{ marginInlineStart: 8 }} color="processing">
              {line.color}
            </Tag>
          )}
          <div>
            {/* Код второй строкой и мелким (Р14): по нему сверяют со складом и со счётом, но
                читают строку по наименованию — вынеси код в свою колонку, и он отнял бы ширину
                у названия позиции, ради которого таблицу и открывают. */}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {line.code}
            </Typography.Text>
          </div>
        </span>
      ),
    },
    {
      key: 'requestedQuantity',
      title: 'Сколько просили',
      dataIndex: 'requestedQuantity',
      width: 140,
      align: 'right',
    },
    ...(factShown
      ? ([
          {
            key: 'issuedQuantity',
            title: 'Сколько выдали',
            dataIndex: 'issuedQuantity',
            width: 140,
            align: 'right',
            /*
             * «Нет отметки» и «выдали ноль» — разные состояния, и показывать их одинаково нельзя:
             * первое ждёт исполнителя, второе — законченная работа («съездили, тонер оказался
             * цел», В9б).
             */
            render: (_v, line) =>
              line.issuedQuantity == null ? (
                <Typography.Text type="secondary">не отмечено</Typography.Text>
              ) : (
                line.issuedQuantity
              ),
          },
          {
            key: 'issueNote',
            title: 'Причина расхождения',
            dataIndex: 'issueNote',
            render: (_v, line) =>
              line.issueNote || <Typography.Text type="secondary">—</Typography.Text>,
          },
        ] satisfies TableColumnsType<ServiceRequestConsumableDto>)
      : []),
  ];

  return (
    <Table rowKey="id" size="small" pagination={false} columns={columns} dataSource={[...lines]} />
  );
}
