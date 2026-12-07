import { Button } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import type { CounterpartyDto } from '@technic/contracts';
import { counterpartyTypeOptions } from '@entities/counterparty';
import { FilterBar } from '@features/filter-bar';
import { DataTable, PageTableLayout, sortOptionsFrom, type FilterDefinition } from '@shared/ui';
import type { CounterpartyRegistryActions } from '../model/types';
import { useCounterpartyRegistry } from '../model/useCounterpartyRegistry';
import { counterpartyRegistryCard, counterpartyRegistryColumns } from './counterpartyRegistryView';

/** Counterparty list, filters and responsive presentation; writes enter through feature ports. */
export function CounterpartyRegistry(actions: CounterpartyRegistryActions) {
  const model = useCounterpartyRegistry();
  const columns = counterpartyRegistryColumns(actions);
  const card = counterpartyRegistryCard(actions);

  /**
   * One description draws the desktop strip and the phone sheet (ADR 0030, FSD plan §3.3): two
   * descriptions of the same filters drifted apart silently.
   */
  const typeFilter: FilterDefinition = {
    kind: 'select',
    key: 'type',
    label: 'Тип контрагента',
    // «Все типы» is a chosen option on the strip, not an empty field (owner, 07.12.2026, X5): the
    // type is read from the list's own parameters, so a reset or a step back never leaves the
    // field behind. The sheet does not list it — it clears the field instead.
    value: model.params.type ?? '',
    options: counterpartyTypeOptions,
    allOption: { value: '', label: 'Все типы' },
    placeholder: 'Все типы',
    width: 260,
    searchable: false,
    clearable: false,
    onChange: (type) =>
      model.setParams((current) => ({ ...current, type: type || undefined, page: 1 })),
  };
  const archiveFilter: FilterDefinition[] = actions.canSeeArchive
    ? [
        {
          kind: 'toggle',
          key: 'includeDeleted',
          label: 'Показать архив',
          value: model.params.includeDeleted === 'true',
          onChange: (checked) =>
            model.setParams((current) => ({
              ...current,
              includeDeleted: checked ? 'true' : undefined,
              page: 1,
            })),
        },
      ]
    : [];
  /**
   * On the desktop activity is asked in its column header (`filters: true`), which the 19.10
   * decision keeps apart from the strip; the phone has no headers, so its sheet asks it here.
   */
  const activityFilter: FilterDefinition = {
    kind: 'select',
    key: 'isActive',
    label: 'Активность',
    value: model.params.isActive,
    options: [
      { value: 'true', label: 'Активные' },
      { value: 'false', label: 'Неактивные' },
    ],
    placeholder: 'Все',
    onChange: (value) => model.setParams((current) => ({ ...current, isActive: value, page: 1 })),
  };

  return (
    <PageTableLayout
      filters={<FilterBar filters={[typeFilter, ...archiveFilter]} />}
      mobile={{
        // The desktop asks this in a column header (`searchKeys`), which the 19.10 decision keeps
        // apart from the filter strip; the phone has no headers, so its panel asks it here.
        search: {
          value: model.params.search,
          placeholder: 'Наименование или ИНН',
          onChange: (search) => model.setParams((current) => ({ ...current, search, page: 1 })),
        },
        filters: [typeFilter, activityFilter, ...archiveFilter],
        sort: {
          options: sortOptionsFrom(columns, { name: 'Наименование' }),
          sortBy: model.params.sortBy,
          sortOrder: model.params.sortOrder,
          onChange: model.setSort,
        },
        primaryAction: {
          label: 'Добавить контрагента',
          icon: <PlusOutlined />,
          onClick: actions.create,
        },
      }}
      extra={
        <Button type="primary" icon={<PlusOutlined />} onClick={actions.create}>
          Добавить контрагента
        </Button>
      }
    >
      <DataTable<CounterpartyDto>
        columns={columns}
        card={card}
        data={model.data?.items ?? []}
        total={model.data?.total ?? 0}
        loading={model.isFetching}
        page={model.params.page}
        pageSize={model.params.pageSize}
        sortBy={model.params.sortBy}
        sortOrder={model.params.sortOrder}
        onChange={model.onTableChange}
      />
    </PageTableLayout>
  );
}
