import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import LoginPage from './LoginPage';
import SnackbarProvider from './SnackbarProvider';

const fetchMock = vi.fn<typeof fetch>();
const widgets: { sitekey: string; callback: (token: string) => void }[] = [];
const remove = vi.fn();

beforeEach(() => {
  widgets.length = 0;
  vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'site-key');
  window.turnstile = {
    render: (_container, options) => `widget-${widgets.push(options)}`,
    remove,
  };
  fetchMock.mockImplementation(
    async () => new Response(JSON.stringify({ challengeId: 'challenge-1' }))
  );
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  delete window.turnstile;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('a code can be requested only with a fresh token', async () => {
  render(
    <MemoryRouter>
      <SnackbarProvider>
        <LoginPage />
      </SnackbarProvider>
    </MemoryRouter>
  );
  fireEvent.change(screen.getByPlaceholderText('you@example.com'), {
    target: { value: 'a@example.com' },
  });
  const button = () =>
    screen.getByRole<HTMLButtonElement>('button', {
      name: 'Request OTP via Email',
    });
  expect(button().disabled).toBe(true);

  await vi.waitFor(() => expect(widgets).toHaveLength(1));
  expect(widgets[0].sitekey).toBe('site-key');
  act(() => widgets[0].callback('token-1'));
  expect(button().disabled).toBe(false);
  fireEvent.click(button());
  await screen.findByText(/check your email/);

  const [, init] = fetchMock.mock.calls.find(([url]) =>
    String(url).endsWith('/auth/request-otp')
  )!;
  expect(JSON.parse(String(init?.body))).toEqual({
    email: 'a@example.com',
    turnstileToken: 'token-1',
  });

  // The token is spent: a new widget replaces the old one.
  await vi.waitFor(() => expect(widgets).toHaveLength(2));
  expect(remove).toHaveBeenCalledWith('widget-1');
  expect(button().disabled).toBe(true);
});
