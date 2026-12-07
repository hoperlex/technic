import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { apiFetch } from '@shared/api';
import { serviceRequestsApi } from '@entities/service-request';
import { wasteTicketsApi } from '@entities/waste-ticket';
import { autoPartReceiptApi } from '@entities/auto-part-receipt';
import { useServiceChatUnreadCount } from '@features/service-chat';
import { useServiceChatFeed } from '../src/features/service-chat/model/useServiceChatFeed';
import { json, mockHttp } from './http';
import { createTestQueryClient, renderWithUser } from './render';
import { authUser } from './factories/auth';

/**
 * `X-Background: 1` (ADR 0261, decision 9): requests nobody is waiting for — polling by a timer, the
 * status of a batch — say so, and the single sign-on session of stage 3 does not count them as
 * activity, so a tab abandoned open cannot keep it alive. The mark lives in the transport once
 * (`background`), and the polling call sites pass it.
 *
 * What is pinned is the split as much as the mark: a request a person made (opening the discussion,
 * pressing «Распознать») must NOT carry it, or the abandoned-tab rule would count nothing at all.
 */

const BACKGROUND = 'x-background';
const PAGE = { items: [], hasMore: false, lastSeq: 0, readThroughSeq: 0 };

afterEach(() => vi.useRealTimers());

describe('the transport', () => {
  it('marks a request only when asked to', async () => {
    const http = mockHttp({ 'GET /objects': () => json({ ok: true }) });

    await apiFetch('/objects');
    await apiFetch('/objects', { background: true });

    expect(http.calls.map((c) => c.headers.get(BACKGROUND))).toEqual([null, '1']);
  });
});

describe('the polled endpoints', () => {
  it('the unread-count, ticket health, audit operations and OCR status are background', async () => {
    const http = mockHttp({
      'GET /service-requests/unread-count': () => json({ count: 0 }),
      'GET /waste-requests/ticket-recognition/health': () => json({}),
      'GET /waste-requests/ticket-audit/operations': () => json({}),
      'GET /auto-part-receipts/scans/:id/recognition': () => json({ status: 'idle' }),
    });

    await serviceRequestsApi.chatUnreadCount();
    await wasteTicketsApi.health();
    await wasteTicketsApi.auditOperations();
    await autoPartReceiptApi.recognition('file-1');

    expect(http.calls.map((c) => c.headers.get(BACKGROUND))).toEqual(['1', '1', '1', '1']);
  });

  it('what a person does on the same screens is not', async () => {
    const http = mockHttp({
      'GET /service-requests/:id/messages': () => json(PAGE),
      'POST /auto-part-receipts/scans/:id/recognize': () => json({ status: 'pending' }),
    });

    // Opening the discussion and loading older messages are the person's actions.
    await serviceRequestsApi.chatPage('r1');
    await serviceRequestsApi.chatPage('r1', { beforeSeq: 5 });
    await serviceRequestsApi.chatPage('r1', { afterSeq: 5 }, { background: true });
    await autoPartReceiptApi.recognize('file-1');

    expect(http.calls.map((c) => c.headers.get(BACKGROUND))).toEqual([null, null, '1', null]);
  });
});

describe('the call sites', () => {
  it('the section badge polls the unread count in the background', async () => {
    const http = mockHttp({ 'GET /service-requests/unread-count': () => json({ count: 3 }) });
    function Badge() {
      return <div>{`непрочитано: ${useServiceChatUnreadCount()}`}</div>;
    }

    // The badge asks only of those who can see requests themselves (`serviceRequests.read`).
    const reader = authUser();
    renderWithUser(<Badge />, {
      user: { ...reader, permissions: [...reader.permissions, 'serviceRequests.read'] },
    });

    expect(await screen.findByText('непрочитано: 3')).toBeTruthy();
    expect(http.lastCall('GET /service-requests/unread-count')!.headers.get(BACKGROUND)).toBe('1');
  });

  it('the open discussion loads in the foreground and polls in the background', async () => {
    const http = mockHttp({
      'GET /service-requests/:id/messages': () => json(PAGE),
      'POST /service-requests/:id/messages/read': () => json({ readThroughSeq: 0, lastSeq: 0 }),
    });
    const queryClient = createTestQueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    // Only the interval is faked: the network and React Query keep their real timers.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    renderHook(() => useServiceChatFeed('r1'), { wrapper });
    await waitFor(() => expect(http.countOf('GET /service-requests/:id/messages')).toBe(1));

    vi.advanceTimersByTime(20_000);
    await waitFor(() => expect(http.countOf('GET /service-requests/:id/messages')).toBe(2));

    const loads = http.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/messages'));
    expect(loads.map((c) => c.headers.get(BACKGROUND))).toEqual([null, '1']);
  });
});
