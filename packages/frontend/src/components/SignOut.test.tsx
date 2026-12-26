import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import App from '../App';

let signedIn = true;
let finishLogout = () => {};

function open(path: string) {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/auth/logout')) {
      await new Promise<void>((resolve) => (finishLogout = resolve));
      signedIn = false;
      return new Response('{}');
    }
    return signedIn
      ? new Response(JSON.stringify({ sub: 'a@example.com', role: 'guest' }))
      : new Response('{}', { status: 401 });
  });
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>
  );
}

const openMenu = () =>
  fireEvent.click(screen.getByTestId('MenuIcon').closest('button')!);
const loginHeading = () => screen.queryByText('Login to Shouldntve');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  signedIn = true;
});

test('signed-in users get no Login option and skip the login page', async () => {
  open('/login');
  await screen.findByText(/You're signed in/);
  expect(loginHeading()).toBeNull();
  openMenu();
  expect(screen.queryByText('Login')).toBeNull();
});

test('sign out goes to the login page once the session is cleared', async () => {
  open('/');
  fireEvent.click(await screen.findByRole('button', { name: 'Sign Out' }));
  expect(loginHeading()).toBeNull();

  finishLogout();
  await screen.findByText('Login to Shouldntve');
  openMenu();
  await screen.findByText('Login');
});
