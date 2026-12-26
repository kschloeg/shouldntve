import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import MainPage from './MainPage';
import SnackbarProvider from './SnackbarProvider';

const sent: { url: string; body: unknown }[] = [];
const users = [
  { email: 'a@example.com', role: 'admin', roleLocked: true },
  { email: 'b@example.com', role: 'guest', roleLocked: false },
];

function signedIn(role: string) {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      sent.push({ url, body: JSON.parse(String(init.body)) });
    }
    if (init?.method === 'POST') sent.push({ url, body: null });
    const body = String(url).endsWith('/protected')
      ? { sub: 'a@example.com', role }
      : users;
    return new Response(JSON.stringify(body));
  });
  render(
    <MemoryRouter>
      <SnackbarProvider>
        <MainPage />
      </SnackbarProvider>
    </MemoryRouter>
  );
  return screen.findAllByText('a@example.com');
}

const button = () =>
  screen.queryByRole('button', { name: 'Send MN Sports Scores' });

afterEach(() => {
  cleanup();
  sent.length = 0;
  vi.unstubAllGlobals();
});

test('admins see the sports button and can change roles', async () => {
  await signedIn('admin');
  const select = await screen.findByLabelText<HTMLSelectElement>(
    'Role for b@example.com'
  );
  expect(button()).not.toBeNull();
  expect(
    screen.getByLabelText<HTMLSelectElement>('Role for a@example.com').disabled
  ).toBe(true);

  fireEvent.change(select, { target: { value: 'member' } });
  await screen.findByText('b@example.com is now member');
  expect(sent).toEqual([
    {
      url: 'https://api.test/users/role',
      body: { email: 'b@example.com', role: 'member' },
    },
  ]);
});

test('admins can email the usage report', async () => {
  await signedIn('admin');
  fireEvent.click(
    await screen.findByRole('button', { name: 'Email Usage Report' })
  );
  await screen.findByText('Report is on its way to your inbox');
  expect(sent).toEqual([{ url: 'https://api.test/reports/send', body: null }]);
});

test('members see neither', async () => {
  await signedIn('member');
  await screen.findByText('b@example.com');
  expect(button()).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'Email Usage Report' })
  ).toBeNull();
  expect(screen.queryByLabelText('Role for b@example.com')).toBeNull();
});
