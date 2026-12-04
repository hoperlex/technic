import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { useLocation } from 'react-router';
import {
  permissionsFor,
  type GarageVehicleDto,
  type GarageVehicleListDto,
  type GarageVehiclesSummaryDto,
  type Role,
  type VehicleRouteRequestDto,
  type WaybillDto,
} from '@technic/contracts';
import { json, mockHttp, type RouteMap } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { emptyList, list } from './factories/common';
import { EntityLink } from '../src/shared/ui';
import { RouteRequestRow } from '@widgets/vehicle-route-windows';
import { WaybillsPage } from '../src/pages/waybills';
import { GarageVehiclesTab } from '../src/pages/garage/GarageVehiclesTab';

/**
 * Номер чужой записи, который открывает окно и никуда не уводит (ADR 0120, план
 * `docs/vehicle-routes-modal-plan.md` §3.5 и §5).
 *
 * Куда ведут адреса — дело `entity-cross-links`. Здесь проверяется вторая половина того же
 * решения: что происходит по нажатию. Номер остался настоящей ссылкой — его открывают соседней
 * вкладкой и шлют письмами, — но обычный клик по нему больше не уходит по адресу, а открывает
 * запись окном поверх той страницы, где о ней спросили. Обе половины ломаются молча:
 *
 * — забудь `preventDefault` — и окно откроется, но страница под ним успеет смениться, унеся
 *   фильтры, ради которых её и открыли;
 * — перехвати клик с модификатором — и Ctrl перестанет открывать соседнюю вкладку, а Shift
 *   окно браузера: ссылка, ставшая кнопкой, снаружи выглядит прежней;
 * — забудь про право — и окно откроется там, где номер обязан оставаться текстом. Это уже не
 *   удобство, а дыра: показали бы то, чего роли не положено, и без адреса, по которому это
 *   заметно.
 *
 * The last point is checked on live mechanic screens (§3.5): the role holds both the waybill journal
 * and the garage (`waybills.read`, `garage.read`). Since ADR 0241 it also reads requests
 * (`vehicleRequests.read`) but still does not move them (`vehicleRequests.status`;
 * `packages/contracts/src/permissions.ts`, `mechanic`), so the two numbers part ways: a request
 * number opens the window, a route number stays text. The status-independent window address
 * (`?request=…`) would knock the barrier down were it not for the wrappers
 * `vehicleRequestViewLink` and `vehicleRouteLink`: for an account without the right, journal
 * vouchers and occupancy requests would turn into links ending in the message «Заявка не найдена
 * или недоступна».
 */

/** Адрес страницы под ссылкой: ушли по нему или остались там, где стояли. */
function LocationProbe() {
  const location = useLocation();
  return <div data-testid="path">{`${location.pathname}${location.search}`}</div>;
}

/** Ссылка по видимому номеру. `null` — номер показан текстом, и это отдельное состояние. */
const linkFor = (text: string): HTMLAnchorElement | null =>
  [...document.querySelectorAll('a')].find((a) => a.textContent === text) ?? null;

describe('номер записи ссылкой, открывающей окно', () => {
  const ROUTE_HREF = '/vehicle-requests?route=route-1';

  it('обычным кликом открывает окно и оставляет страницу на месте', () => {
    const onActivate = vi.fn();
    renderWithUser(
      <>
        <LocationProbe />
        <EntityLink to={ROUTE_HREF} title="Открыть маршрут" onActivate={onActivate}>
          Р-12
        </EntityLink>
      </>,
      // Страница с отбором в адресе: ровно её и жалко потерять ради вопроса «что там за рейс».
      { route: '/waybills?number=260604-646-00000004897' },
    );

    const link = screen.getByText('Р-12');
    // Адрес настоящий и при перехваченном клике: им ссылку открывают соседней вкладкой браузера
    // и шлют письмами, а ссылка, ставшая кнопкой, обоих способов лишается.
    expect(link.getAttribute('href')).toBe(ROUTE_HREF);

    // `fireEvent` отвечает `false`, когда событие погасили: это и означает «переход не
    // состоялся». Без `preventDefault` окно открылось бы поверх уже другой страницы.
    expect(fireEvent.click(link)).toBe(false);
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('path').textContent).toBe('/waybills?number=260604-646-00000004897');
  });

  it('с Ctrl, Meta и Shift не открывает окна и оставляет переход браузеру', () => {
    const onActivate = vi.fn();
    renderWithUser(
      <EntityLink to={ROUTE_HREF} title="Открыть маршрут" onActivate={onActivate}>
        Р-12
      </EntityLink>,
    );

    const link = screen.getByText('Р-12');
    /*
     * Три способа браузера открыть адрес: Ctrl — соседней вкладкой, Meta — тем же на макбуке,
     * Shift — отдельным окном. Все три к ссылке и обращены, и подменять их своим окном значило бы
     * ломать ссылку: списком рейсов пользуются, держа рядом два-три открытых.
     *
     * Событие поэтому не гасится вовсе — умолчание остаётся браузеру, и `onActivate` не зовётся.
     */
    for (const [name, modifier] of [
      ['Ctrl', { ctrlKey: true }],
      ['Meta', { metaKey: true }],
      ['Shift', { shiftKey: true }],
    ] as const) {
      expect(fireEvent.click(link, modifier), name).toBe(true);
      expect(onActivate, name).not.toHaveBeenCalled();
    }
  });

  it('без права остаётся прежним текстом: ни ссылки, ни окна', () => {
    const onActivate = vi.fn();
    // `null` возвращают обёртки перехода в слайсах записей, когда роли цель не положена. Право
    // спрашивается один раз, при вычислении адреса, и второй двери мимо него у номера нет.
    renderWithUser(
      <EntityLink to={null} title="Открыть маршрут" onActivate={onActivate}>
        Р-12
      </EntityLink>,
    );

    const number = screen.getByText('Р-12');
    expect(number.tagName).not.toBe('A');
    expect(document.querySelector('a')).toBeNull();

    fireEvent.click(number);
    expect(onActivate).not.toHaveBeenCalled();
  });
});

const ROUTE_REQUEST: VehicleRouteRequestDto = {
  requestId: 'req-1',
  displayNumber: 'ТС-501',
  position: 1,
  status: 'confirmed',
  customerName: 'Объект А',
  loadingLocation: 'Карьер',
  unloadingLocation: 'Площадка 1',
  scheduledAt: '2026-08-18T06:00:00.000Z',
  scheduledTimeUnspecified: false,
  cargoLabel: '12 м³',
};

describe('номер заявки в составе рейса', () => {
  it('открывает читалку заявки поверх рейса, а не уводит в список заявок', () => {
    const openRequest = vi.fn();
    renderWithUser(
      <>
        <LocationProbe />
        <RouteRequestRow
          item={ROUTE_REQUEST}
          frozen={false}
          busy={false}
          onDetach={vi.fn()}
          onTransfer={null}
        />
      </>,
      { routeModal: { openRequest }, route: '/vehicle-requests?route=route-1' },
    );

    /*
     * Исходная просьба заказчика: до реформы номер в составе был обычным текстом — из рейса в
     * заявку не попасть вовсе, её искали руками в списке. Теперь она открывается окном поверх
     * рейса, который как раз собирают, и рейс при этом остаётся в адресе: уход на вкладку заявок
     * стоил бы разбора собранного.
     */
    const number = screen.getByText('ТС-501').closest('a');
    expect(number?.getAttribute('href')).toBe('/vehicle-requests?request=req-1');

    fireEvent.click(number!);
    expect(openRequest).toHaveBeenCalledWith('req-1');
    expect(screen.getByTestId('path').textContent).toBe('/vehicle-requests?route=route-1');
  });
});

const WAYBILL: WaybillDto = {
  id: 'w-1',
  number: '260604-646-00000004897',
  formCode: '4p',
  status: 'issued',
  issuedForDate: '2026-08-18',
  periodFrom: null,
  periodTo: null,
  organizationName: 'ООО «СУ-10»',
  vehicleId: 'v-1',
  vehicleLabel: 'КамАЗ 65201 · Е646СК799',
  driverPersonId: 'p-1',
  driverName: 'Иванов Иван Иванович',
  withTrailer: false,
  trailerLabel: '',
  issuedByName: 'Диспетчер',
  issuedAt: '2026-08-18T06:00:00.000Z',
  cancelledByName: null,
  cancelledAt: null,
  cancelReason: '',
  printedAt: null,
  exportedAt: null,
  isCorrection: false,
  correctionReason: '',
  correctsNumber: null,
  correctedByNumber: null,
  // Период не сокращали: след правки пуст у всякого листа, выданного и оставшегося собой.
  periodToOriginal: null,
  trimmedAt: null,
  trimReason: '',
  trips: [],
  issueWarnings: { status: 'clean', warnings: [] },
  routeId: 'route-1',
  routeNumber: 'Р-12',
  requests: [
    {
      requestId: 'req-1',
      displayNumber: 'ТС-501',
      slot: 1,
      objectName: 'Объект А',
      status: 'confirmed',
    },
  ],
  files: [],
};

const ON_DATE = '2026-08-18';

const GARAGE_VEHICLE: GarageVehicleDto = {
  id: 'v-1',
  state: 'on_route',
  status: 'active',
  label: 'Е646СК799',
  registrationNumber: 'Е646СК799',
  garageNumber: '12',
  modelName: 'КамАЗ 65201',
  vehicleTypeId: 'vt-1',
  typeName: 'Самосвалы',
  vehicleCategoryId: null,
  categoryName: null,
  drivers: [{ personId: 'p-1', fullName: 'Иванов Иван Иванович' }],
  busy: [
    {
      kind: 'route',
      routeId: 'route-1',
      displayNumber: 'Р-12',
      purpose: 'freight',
      vehicleId: 'v-1',
      vehicleLabel: 'Е646СК799',
      vehicleModelName: 'КамАЗ 65201',
      vehicleOwnership: 'own',
      vehicleWaybillFormCode: '4p',
      driverPersonId: 'p-1',
      driverName: 'Иванов Иван Иванович',
      moveFrom: '',
      moveTo: '',
      sourceRequest: null,
      requests: [
        {
          requestId: 'req-1',
          displayNumber: 'ТС-501',
          status: 'confirmed',
          customerName: 'Объект А',
          workDate: null,
        },
      ],
      waybill: { waybillId: 'w-1', number: '260604-646-00000004897', status: 'issued' },
    },
  ],
};

const GARAGE_ROUTES: RouteMap = {
  'GET /garage/vehicles': () =>
    json({
      items: [GARAGE_VEHICLE],
      total: 1,
      page: 1,
      pageSize: 50,
      onDate: ON_DATE,
    } satisfies GarageVehicleListDto),
  'GET /garage/vehicles/summary': () =>
    json({
      total: 1,
      free: 0,
      onRoute: 1,
      onSite: 0,
      unavailable: 0,
      routesWithoutDriver: 0,
      onDate: ON_DATE,
    } satisfies GarageVehiclesSummaryDto),
  'GET /vehicle-classifications': () => json([]),
  // Справочник площадок наполняет фильтр отбора по объекту — своих строк среза он не даёт.
  'GET /objects': () => json(emptyList()),
  // Колонка «ТО» спрашивает состояние пакетом на видимую страницу: право на обслуживание у
  // механика есть, и без ответа она молча осталась бы без данных.
  'GET /vehicle-maintenance/snapshot': ({ query }) =>
    json({ on: query.get('on') ?? '', items: [] }),
  // Колонка «Запчасти, ₽» — свой пакетный запрос и никаких особых прав (план чеков, Р14, Р5).
  'GET /auto-part-receipts/vehicles/snapshot': ({ query }) =>
    json({ to: query.get('to') ?? '', items: [] }),
};

/**
 * Both roles of the chief mechanic's service: their sets differ (the chief also cancels blanks and
 * runs drivers), but the boundary here is the same — both read requests since ADR 0241 and neither
 * moves them, so neither may open a route.
 */
const MECHANICS: Role[] = ['mechanic', 'chief_mechanic'];

/**
 * A mechanic whose session refresh took `vehicleRequests.read` away. No live role holds the journal
 * or the garage without that read since ADR 0241 gave it to the mechanics, so the barrier of
 * `vehicleRequestViewLink` on these two screens is kept by a constructed set: losing the right on
 * the fly must turn the number back into text, not leave a link that ends in "not found".
 */
const withoutRequestRead = (role: Role) =>
  authUser({
    role,
    permissions: permissionsFor({
      role,
      counterpartyType: null,
      addons: [],
      grantPermissions: [],
    }).filter((permission) => permission !== 'vehicleRequests.read'),
  });

/** The journal screen with its filter-bar directories; the mechanic reads drivers, vehicles and sites alike. */
function renderJournal(user: ReturnType<typeof authUser>) {
  mockHttp({
    'GET /waybills': () => json(list([WAYBILL])),
    'GET /vehicles': () => json(emptyList()),
    'GET /drivers': () => json(emptyList()),
    'GET /objects': () => json(emptyList()),
  });
  return renderWithUser(<WaybillsPage />, { user });
}

function renderGarageSlice(user: ReturnType<typeof authUser>) {
  mockHttp(GARAGE_ROUTES);
  return renderWithUser(<GarageVehiclesTab date={ON_DATE} dayControls={null} />, { user });
}

describe('барьер механика: рейс текстом, заявка окном', () => {
  it('в журнале путевых листов номер рейса — текст, а номер заявки открывает окно заявки', async () => {
    for (const role of MECHANICS) {
      const { routeModal, unmount } = renderJournal(authUser({ role }));

      // Журнал механику положен целиком — вопрос только в номерах чужих записей в нём.
      expect(await screen.findByText('260604-646-00000004897'), role).toBeDefined();

      // Route: `vehicleRouteLink` returned `null` — the role has no `vehicleRequests.status`.
      expect(linkFor('Р-12'), role).toBeNull();
      expect(screen.getByText('Р-12'), role).toBeDefined();
      // Request: `vehicleRequestViewLink` follows `vehicleRequests.read`, which the mechanics hold
      // since ADR 0241. The number sits in the line «1. ТС-501 — Объект А», so it is found by
      // inclusion.
      expect(linkFor('ТС-501'), role).not.toBeNull();

      fireEvent.click(screen.getByText('Р-12'));
      expect(routeModal.openRoute, role).not.toHaveBeenCalled();
      expect(routeModal.openRequest, role).not.toHaveBeenCalled();

      fireEvent.click(linkFor('ТС-501')!);
      expect(routeModal.openRequest, role).toHaveBeenCalledExactlyOnceWith('req-1');
      expect(routeModal.openRoute, role).not.toHaveBeenCalled();

      unmount();
    }
  });

  it('в срезе гаража — то же, а номер бланка ссылкой остаётся', async () => {
    for (const role of MECHANICS) {
      const { routeModal, unmount } = renderGarageSlice(authUser({ role }));

      expect(await screen.findByText('Е646СК799'), role).toBeDefined();

      expect(linkFor('Р-12'), role).toBeNull();
      expect(screen.getByText('Р-12'), role).toBeDefined();
      expect(linkFor('ТС-501'), role).not.toBeNull();
      /*
       * Контроль на месте: журнал листов механику положен, и номер бланка в той же строке
       * остался настоящей ссылкой. Без него тест проходил бы и на срезе, не отрисовавшем ссылок
       * вовсе, — то есть проверял бы поломку вместо права.
       */
      expect(linkFor('260604-646-00000004897'), role).not.toBeNull();

      fireEvent.click(screen.getByText('Р-12'));
      expect(routeModal.openRoute, role).not.toHaveBeenCalled();
      expect(routeModal.openRequest, role).not.toHaveBeenCalled();

      fireEvent.click(linkFor('ТС-501')!);
      expect(routeModal.openRequest, role).toHaveBeenCalledExactlyOnceWith('req-1');
      expect(routeModal.openRoute, role).not.toHaveBeenCalled();

      unmount();
    }
  });
});

describe('без чтения заявок: номер заявки тоже текст', () => {
  it('в журнале путевых листов', async () => {
    for (const role of MECHANICS) {
      const { routeModal, unmount } = renderJournal(withoutRequestRead(role));

      expect(await screen.findByText('260604-646-00000004897'), role).toBeDefined();

      expect(linkFor('Р-12'), role).toBeNull();
      expect(linkFor('ТС-501'), role).toBeNull();
      expect(screen.getByText(/ТС-501/u), role).toBeDefined();

      fireEvent.click(screen.getByText('Р-12'));
      fireEvent.click(screen.getByText(/ТС-501/u));
      expect(routeModal.openRoute, role).not.toHaveBeenCalled();
      expect(routeModal.openRequest, role).not.toHaveBeenCalled();

      unmount();
    }
  });

  it('в срезе гаража, при этом номер бланка ссылкой остаётся', async () => {
    for (const role of MECHANICS) {
      const { routeModal, unmount } = renderGarageSlice(withoutRequestRead(role));

      expect(await screen.findByText('Е646СК799'), role).toBeDefined();

      expect(linkFor('Р-12'), role).toBeNull();
      expect(linkFor('ТС-501'), role).toBeNull();
      expect(screen.getByText(/ТС-501/u), role).toBeDefined();
      // The same on-the-spot control as above: the screen does render links for what the role may open.
      expect(linkFor('260604-646-00000004897'), role).not.toBeNull();

      fireEvent.click(screen.getByText('Р-12'));
      fireEvent.click(screen.getByText(/ТС-501/u));
      expect(routeModal.openRoute, role).not.toHaveBeenCalled();
      expect(routeModal.openRequest, role).not.toHaveBeenCalled();

      unmount();
    }
  });
});
