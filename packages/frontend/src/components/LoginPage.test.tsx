import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import LoginPage from './LoginPage';
import SnackbarProvider from './SnackbarProvider';

const fetchMock = vi.fn<typeof fetch>();
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

/** The JSON bodies sent to one endpoint. */
const sentTo = (path: string) =>
  fetchMock.mock.calls
    .filter(([url]) => String(url).endsWith(path))
    .map(([, init]) => JSON.parse(String(init?.body)));

function renderPage() {
  render(
    <MemoryRouter>
      <SnackbarProvider>
        <LoginPage />
      </SnackbarProvider>
    </MemoryRouter>
  );
}

function type(placeholder: string, value: string) {
  fireEvent.change(screen.getByPlaceholderText(placeholder), {
    target: { value },
  });
}

const click = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  sessionStorage.clear();
  fetchMock.mockImplementation(async (url) => {
    if (String(url).endsWith('/auth/request-otp')) {
      return json(200, { status: 'ok', challengeId: 'challenge-1' });
    }
    if (String(url).endsWith('/auth/verify-otp')) return json(401, {});
    return json(401, {}); // /protected: signed out
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

test('verify sends the challenge ID from the code request', async () => {
  renderPage();
  type('you@example.com', 'a@example.com');
  click('Request OTP via Email');
  await screen.findByText(/check your email/);

  type('123456', ' 654321 ');
  click('Verify OTP');
  await screen.findByText(/Verify failed: 401/);

  expect(sentTo('/auth/request-otp')).toEqual([{ email: 'a@example.com' }]);
  expect(sentTo('/auth/verify-otp')).toEqual([
    { challengeId: 'challenge-1', code: '654321' },
  ]);
});

test('the challenge ID survives a page reload', async () => {
  sessionStorage.setItem('otpChallengeId', 'saved');
  renderPage();
  type('123456', '111111');
  click('Verify OTP');
  await screen.findByText(/Verify failed/);
  expect(sentTo('/auth/verify-otp')[0].challengeId).toBe('saved');
});

test('verifying before requesting a code calls nothing', async () => {
  renderPage();
  type('123456', '111111');
  click('Verify OTP');
  await screen.findByText('Request a code first');
  expect(sentTo('/auth/verify-otp')).toEqual([]);
});

test('locks the email once a code is sent, until you choose another', async () => {
  renderPage();
  const email = () =>
    screen.getByPlaceholderText<HTMLInputElement>('you@example.com');
  type('you@example.com', 'a@example.com');
  click('Request OTP via Email');
  await screen.findByText(/check your email/);
  expect(email().disabled).toBe(true);

  // Still locked after a reload.
  cleanup();
  renderPage();
  expect(email().disabled).toBe(true);
  expect(email().value).toBe('a@example.com');

  click('Use a different email');
  expect(email().disabled).toBe(false);
  expect(email().value).toBe('');
  type('123456', '111111');
  click('Verify OTP');
  await screen.findByText('Request a code first');
});
