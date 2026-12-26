import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import App from '../App';

function open(path: string, signedIn: boolean) {
  const fetchMock = vi.fn(async (url: string) => {
    if (!String(url).endsWith('/protected')) return new Response('[]');
    return signedIn
      ? new Response(JSON.stringify({ sub: 'a@example.com', role: 'guest' }))
      : new Response('{}', { status: 401 });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>
  );
  return fetchMock;
}

const usersHeading = () => screen.queryByRole('heading', { name: 'Users' });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('the base URL welcomes visitors without a login', async () => {
  open('/', false);
  await screen.findByRole('link', { name: 'Log in' });
  expect(screen.getByText('Welcome to Shouldntve')).toBeTruthy();
  expect(usersHeading()).toBeNull();
});

test('the base URL does not load users when signed in', async () => {
  const fetchMock = open('/', true);
  await screen.findByText(/You're signed in/);
  expect(usersHeading()).toBeNull();
  expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContain(
    'https://api.test/users'
  );
});

test('/users shows the users table', async () => {
  open('/users', true);
  await screen.findByRole('heading', { name: 'Users' });
});
