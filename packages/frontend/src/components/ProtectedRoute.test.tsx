import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';
import ProtectedRoute from './ProtectedRoute';

function visit(role: string) {
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(JSON.stringify({ sub: 'a@example.com', role }))
  );
  render(
    <MemoryRouter>
      <ProtectedRoute minRole="member">
        <p>secret page</p>
      </ProtectedRoute>
    </MemoryRouter>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test.each(['member', 'admin'])('%s gets in', async (role) => {
  visit(role);
  expect(await screen.findByText('secret page')).toBeTruthy();
});

test.each([
  ['guest', /don't have access/],
  ['blocked', /has been blocked/],
])('%s is told why not', async (role, message) => {
  visit(role);
  expect(await screen.findByText(message)).toBeTruthy();
  expect(screen.queryByText('secret page')).toBeNull();
});
