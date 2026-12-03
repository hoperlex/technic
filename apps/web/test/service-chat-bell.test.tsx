import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import {
  SERVICE_CHAT_UNREAD_LIST_LIMIT,
  type AuthUser,
  type ServiceChatUnreadListDto,
} from '@technic/contracts';
import { json, mockHttp, type HttpMock, type RouteMap } from './http';
import { renderWithUser } from './render';
import { authUser } from './factories/auth';
import { serviceOperator } from './factories/service';
import { MOBILE_VIEWPORT, type Viewport } from './viewport';
import { AppLayout } from '../src/app/layout';
import { serviceRequestKeys } from '../src/entities/service-request';

/**
 * The bell of the discussions (ADR 0255): one figure with the blue menu badge, a list read only
 * when the dropdown is opened, a way into the request's chat, «Прочитать всё», the number in the
 * tab title, and a poll that sleeps in a hidden tab.
 *
 * What the tests hold on to is what drifts silently: a bell whose number is its own (a second unread
 * rule), a list asked for before anyone opened it (a request per page load for nothing), and a poll
 * that keeps asking from a tab nobody looks at.
 */

const UNREAD = 'GET /service-requests/unread-count';
const LIST = 'GET /service-requests/unread-list';
const READ_ALL = 'POST /service-requests/messages/read-all';

const OPERATOR: AuthUser = serviceOperator();

const LIST_TWO: ServiceChatUnreadListDto = {
  items: [
    {
      requestId: 'sr-7',
      displayNumber: 'СО-107',
      subject: 'МФУ Kyocera, каб. 214',
      lastMessageAt: '2026-12-02T09:30:00.000Z',
      unread: 2,
    },
    {
      requestId: 'sr-3',
      displayNumber: 'СО-103',
      subject: 'Принтер HP',
      lastMessageAt: '2026-12-01T15:00:00.000Z',
      unread: 1,
    },
  ],
};

/** The address the portal opened, so a row's navigation can be read off the screen. */
function AddressSpy() {
  const { pathname, search } = useLocation();
  return <div data-testid="address">{`${pathname}${search}`}</div>;
}

function renderShell(
  user: AuthUser,
  over: RouteMap = {},
  viewport?: Viewport,
  count = 2,
): HttpMock & { queryClient: QueryClient } {
  const http = mockHttp({
    'GET /releases': () => json([]),
    'GET /service-requests/waiting-count': () => json({ count: 0 }),
    [UNREAD]: () => json({ count }),
    [LIST]: () => json(LIST_TWO),
    ...over,
  });
  const { queryClient } = renderWithUser(
    <Routes>
      <Route path="/" element={<Navigate to="/waste" replace />} />
      <Route element={<AppLayout />}>
        <Route path="/waste" element={<AddressSpy />} />
        <Route path="/office-equipment" element={<AddressSpy />} />
      </Route>
    </Routes>,
    { user, viewport },
  );
  return Object.assign(http, { queryClient });
}

const bell = (name: RegExp | string) => screen.findByRole('button', { name });

afterEach(() => {
  vi.useRealTimers();
  // The sider's collapsed state lives in localStorage and would outlive the test that set it.
  localStorage.clear();
  document.title = '';
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});

describe('the bell and the menu badge are one number', () => {
  it('shows the count of the counter route beside the logo, as the blue badge does', async () => {
    renderShell(OPERATOR);

    expect(await bell('Обсуждения: непрочитанных 2')).toBeDefined();
    expect(await screen.findByTitle('Непрочитанных обсуждений: 2')).toBeDefined();
  });

  it('stands on the phone too, in the top bar, with the same number', async () => {
    renderShell(OPERATOR, {}, MOBILE_VIEWPORT, 5);

    const phoneBell = await bell('Обсуждения: непрочитанных 5');
    expect(phoneBell.className).toContain('chat-bell--touch');
  });

  it('stands beside the collapsed logo too, with the same number and a working dropdown', async () => {
    renderShell(OPERATOR, {}, undefined, 4);
    expect(await bell('Обсуждения: непрочитанных 4')).toBeDefined();
    expect(screen.getByText('АВТО')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Свернуть меню' }));

    // The logo's wordmark is gone — the collapsed layout is what is rendered — and the bell, which
    // moves under the logo there, still carries the one number of the shell.
    await waitFor(() => expect(screen.queryByText('АВТО')).toBeNull());
    const collapsedBell = await bell('Обсуждения: непрочитанных 4');
    fireEvent.click(collapsedBell);
    expect(await screen.findByText('СО-107')).toBeDefined();
  });

  it('is absent for a person who cannot read requests, and the counter is not asked', async () => {
    const http = renderShell(authUser({ role: 'dispatcher' }));

    await waitFor(() => expect(http.countOf('GET /releases')).toBe(1));
    expect(screen.queryByRole('button', { name: /Обсуждения/ })).toBeNull();
    expect(http.countOf(UNREAD)).toBe(0);
  });

  it('stays visible without a number when nothing is unread', async () => {
    renderShell(OPERATOR, {}, undefined, 0);

    expect(await bell('Обсуждения')).toBeDefined();
  });
});

describe('the list is read when the dropdown opens', () => {
  it('asks for nothing before the click, then shows the rows', async () => {
    const http = renderShell(OPERATOR);
    fireEvent.click(await bell(/Обсуждения/));

    expect(await screen.findByText('СО-107')).toBeDefined();
    expect(screen.getByText('СО-103')).toBeDefined();
    expect(screen.getByText(/МФУ Kyocera, каб\. 214/)).toBeDefined();
    expect(screen.getByText(/Новых: 2/)).toBeDefined();
    expect(http.countOf(LIST)).toBe(1);
  });

  it('is not requested while the dropdown stays closed', async () => {
    const http = renderShell(OPERATOR);
    await bell(/Обсуждения/);
    await waitFor(() => expect(http.countOf(UNREAD)).toBe(1));

    expect(http.countOf(LIST)).toBe(0);
  });

  it('says that only the latest rows are shown when a full list is under a larger number', async () => {
    const full: ServiceChatUnreadListDto = {
      items: Array.from({ length: SERVICE_CHAT_UNREAD_LIST_LIMIT }, (_, i) => ({
        requestId: `sr-${i}`,
        displayNumber: `СО-${200 + i}`,
        subject: `Аппарат ${i}`,
        lastMessageAt: '2026-12-02T09:30:00.000Z',
        unread: 1,
      })),
    };
    renderShell(OPERATOR, { [LIST]: () => json(full) }, undefined, 23);
    fireEvent.click(await bell(/Обсуждения/));

    expect(
      await screen.findByText(`Показаны последние ${SERVICE_CHAT_UNREAD_LIST_LIMIT} из 23`),
    ).toBeDefined();
  });

  it('does not claim a cut when a short list meets a larger number: that is skew, not a cap', async () => {
    // The number is from the poll and the list from the open: a message that arrived in between
    // makes the number larger than a list that is nowhere near the cap.
    renderShell(OPERATOR, { [UNREAD]: () => json({ count: 3 }) }, undefined, 3);
    fireEvent.click(await bell(/Обсуждения/));

    expect(await screen.findByText('СО-107')).toBeDefined();
    expect(screen.queryByText(/Показаны последние/)).toBeNull();
  });

  it('asks the counter again when it opens, so the badge and the panel agree', async () => {
    const http = renderShell(OPERATOR);
    const lit = await bell('Обсуждения: непрочитанных 2');
    await waitFor(() => expect(http.countOf(UNREAD)).toBe(1));
    // Everything was read elsewhere, and the poll has not told yet.
    http.use({ [UNREAD]: () => json({ count: 0 }), [LIST]: () => json({ items: [] }) });

    fireEvent.click(lit);

    await waitFor(() => expect(http.countOf(UNREAD)).toBe(2));
    expect(await screen.findByText('Непрочитанного нет')).toBeDefined();
    // Not a lit badge above «nothing unread»: opening moved the number as well.
    expect(await bell('Обсуждения')).toBeDefined();
  });

  it('shows an empty state instead of rows when nothing is unread', async () => {
    renderShell(OPERATOR, { [LIST]: () => json({ items: [] }) }, undefined, 0);
    fireEvent.click(await bell('Обсуждения'));

    expect(await screen.findByText('Непрочитанного нет')).toBeDefined();
  });
});

describe('a row opens the request with its discussion', () => {
  it('navigates to the card with the chat expanded and closes the dropdown', async () => {
    renderShell(OPERATOR);
    fireEvent.click(await bell(/Обсуждения/));

    fireEvent.click(await screen.findByText('СО-103'));

    expect(screen.getByTestId('address').textContent).toBe(
      '/office-equipment?tab=requests&open=sr-3&chat=1',
    );
    await waitFor(() => expect(screen.queryByText('Показаны последние')).toBeNull());
    await waitFor(() => expect(screen.queryByText('СО-107')).toBeNull());
  });
});

describe('«Прочитать всё»', () => {
  it('posts the addressed-to-me flag, reports the count and asks the counter again', async () => {
    const http = renderShell(OPERATOR, { [READ_ALL]: () => json({ count: 2 }) });
    fireEvent.click(await bell(/Обсуждения/));
    await screen.findByText('СО-107');
    const before = http.countOf(UNREAD);

    fireEvent.click(screen.getByRole('button', { name: /Прочитать всё/ }));

    await waitFor(() => expect(http.countOf(READ_ALL)).toBe(1));
    // «All» is what the bell counts, not the person's whole scope: the flag makes the server clear
    // only the requests with an unread message addressed to the person (ADR 0255). No filter
    // travels with it.
    expect(http.lastCall(READ_ALL)!.body).toEqual({ addressedToMe: true });
    expect(await screen.findByText('Отмечено прочитанными заявок: 2')).toBeDefined();
    await waitFor(() => expect(http.countOf(UNREAD)).toBeGreaterThan(before));
  });
});

describe('the tab title', () => {
  it('carries the number while something is unread and gives the title back at zero', async () => {
    document.title = 'АВТО';
    const http = renderShell(OPERATOR, {}, undefined, 2);
    await bell(/Обсуждения/);
    await waitFor(() => expect(document.title).toBe('(2) АВТО'));

    http.use({ [UNREAD]: () => json({ count: 0 }) });
    await act(() =>
      http.queryClient.invalidateQueries({ queryKey: serviceRequestKeys.chatUnreadCount() }),
    );
    await waitFor(() => expect(document.title).toBe('АВТО'));
  });
});

describe('the poll', () => {
  const hide = () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  };

  it('asks again every 45 seconds while the tab is visible', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const http = renderShell(OPERATOR);
    await bell(/Обсуждения/);
    await waitFor(() => expect(http.countOf(UNREAD)).toBe(1));

    await act(async () => {
      vi.advanceTimersByTime(45_000);
    });
    await waitFor(() => expect(http.countOf(UNREAD)).toBe(2));
  });

  it('does not ask from a hidden tab', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const http = renderShell(OPERATOR);
    await bell(/Обсуждения/);
    await waitFor(() => expect(http.countOf(UNREAD)).toBe(1));

    act(() => hide());
    await act(async () => {
      vi.advanceTimersByTime(3 * 45_000);
    });
    // A beat for any request the timers might have started.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

    expect(http.countOf(UNREAD)).toBe(1);
  });
});
