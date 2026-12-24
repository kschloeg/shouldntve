import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import MainPage from './MainPage';
import SnackbarProvider from './SnackbarProvider';

function signedIn(isAdmin: boolean) {
  vi.stubGlobal('fetch', async (url: string) => {
    const body = String(url).endsWith('/protected')
      ? { sub: 'a@example.com', isAdmin }
      : [];
    return new Response(JSON.stringify(body));
  });
  render(
    <MemoryRouter>
      <SnackbarProvider>
        <MainPage />
      </SnackbarProvider>
    </MemoryRouter>
  );
  return screen.findByText('a@example.com');
}

const button = () =>
  screen.queryByRole('button', { name: 'Send MN Sports Scores' });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('admins see the sports button', async () => {
  await signedIn(true);
  await vi.waitFor(() => expect(button()).not.toBeNull());
});

test('other users do not', async () => {
  await signedIn(false);
  expect(button()).toBeNull();
});
