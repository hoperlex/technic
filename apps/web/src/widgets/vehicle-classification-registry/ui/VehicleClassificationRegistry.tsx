import { Button } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import type { VehicleClassificationDto, VehicleTypeDto } from '@technic/contracts';
import { FilterBar } from '@features/filter-bar';
import {
  DataTable,
  DeferredSearchInput,
  PageTableLayout,
  sortOptionsFrom,
  type FilterDefinition,
} from '@shared/ui';
import { useVehicleClassificationRegistry } from '../model/useVehicleClassificationRegistry';
import { classificationCard, classificationColumns } from './classificationPresentation';

interface Props {
  onCreate: () => void;
  onEdit: (type: VehicleTypeDto) => void;
  onOpenCard: (type: VehicleTypeDto) => void;
  onToggle: (row: VehicleClassificationDto, next: boolean) => void;
  togglePending: boolean;
}

const activityOptions = [
  { value: 'true', label: 'Активные' },
  { value: 'false', label: 'Неактивные' },
];

/** The two-level vehicle classifier rendered as one server-backed registry (ADR 0028). */
export function VehicleClassificationRegistry({
  onCreate,
  onEdit,
  onOpenCard,
  onToggle,
  togglePending,
}: Props) {
  const registry = useVehicleClassificationRegistry();
  const columns = classificationColumns({
    typeById: registry.typeById,
    togglePending,
    onToggle,
    onEdit,
    onOpenCard,
  });
  const card = classificationCard({
    typeById: registry.typeById,
    togglePending,
    onToggle,
    onEdit,
    onOpenCard,
  });

  // One description draws the desktop strip and the phone sheet (ADR 0030, FSD plan §3.3): two
  // descriptions of the same filters drifted apart silently. No search here: on the phone it is a
  // line in the list panel (ADR 0042), and a field in the sheet would ask the same thing twice.
  const filters: FilterDefinition[] = [
    {
      kind: 'select',
      key: 'kindId',
      label: 'Вид техники',
      value: registry.params.kindId,
      options: registry.kindOptions,
      placeholder: 'Любой вид',
      desktopPlaceholder: 'Вид',
      width: 200,
      searchable: false,
      onChange: (kindId) => registry.patchParams({ kindId }),
    },
    {
      kind: 'select',
      key: 'isActive',
      label: 'Активность',
      value: registry.params.isActive,
      options: activityOptions,
      placeholder: 'Все',
      desktopPlaceholder: 'Активность',
      width: 150,
      searchable: false,
      onChange: (isActive) => registry.patchParams({ isActive }),
    },
  ];

  // Enter on both sides (owner, 07.12.2026, X4): a pause in typing a code fetched a useless page.
  const applySearch = (search: string | undefined) => registry.patchParams({ search });

  return (
    <PageTableLayout
      filters={
        <FilterBar
          filters={filters}
          leading={
            <DeferredSearchInput
              applyOn="enter"
              placeholder="Поиск (код, тип, категория)"
              style={{ width: 220 }}
              value={registry.params.search}
              onChange={applySearch}
            />
          }
        />
      }
      extra={
        <Button type="primary" icon={<PlusOutlined />} onClick={onCreate}>
          Добавить
        </Button>
      }
      // On a phone the directory is read as cards; search and filters live in the panel and the
      // sheet (ADR 0042).
      mobile={{
        search: {
          value: registry.params.search,
          placeholder: 'Код, тип, категория',
          applyOn: 'enter',
          onChange: applySearch,
        },
        filters,
        sort: {
          options: sortOptionsFrom(columns, { label: 'Тип/категория' }),
          sortBy: registry.params.sortBy,
          sortOrder: registry.params.sortOrder,
          onChange: (sortBy, sortOrder) =>
            registry.setParams((current) => ({
              ...current,
              sortBy: sortBy ?? 'sortOrder',
              sortOrder: sortOrder ?? 'asc',
              page: 1,
            })),
        },
        primaryAction: { label: 'Добавить тип', icon: <PlusOutlined />, onClick: onCreate },
      }}
    >
      <DataTable
        columns={columns}
        card={card}
        rowKey="key"
        data={registry.rows}
        total={registry.total}
        loading={registry.loading}
        page={registry.params.page}
        pageSize={registry.params.pageSize}
        sortBy={registry.params.sortBy}
        sortOrder={registry.params.sortOrder}
        onChange={registry.changeTable}
      />
    </PageTableLayout>
  );
}
