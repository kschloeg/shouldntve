import { useState, useEffect } from 'react';
import { apiFetch } from '../utils/apiClient';
import type { Role } from '../utils/roles';

type AuthUser = { email?: string; sub?: string; role?: Role } | null;

export default function useAuth() {
  const [user, setUser] = useState<AuthUser>(null);
  const [initializing, setInitializing] = useState(true);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const who = await apiFetch(
          `${import.meta.env.VITE_API_URL}/protected`,
          {
            method: 'GET',
            skipAuthRedirect: true,
          }
        );
        if (!mounted) return;
        if (who.ok) {
          const wj = await who.json();
          if (wj && wj.sub) setUser({ email: wj.sub, role: wj.role });
        }
      } catch (e) {
        console.error('useEffect fetch protected error', e);
      }
      if (mounted) setInitializing(false);
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const requestOtp = async (body: {
    email: string;
    turnstileToken?: string;
  }) => {
    const res = await apiFetch(
      `${import.meta.env.VITE_API_URL}/auth/request-otp`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        skipAuthRedirect: true,
      }
    );
    return res;
  };

  const verifyOtp = async (body: { challengeId: string; code: string }) => {
    const res = await apiFetch(
      `${import.meta.env.VITE_API_URL}/auth/verify-otp`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        skipAuthRedirect: true,
      }
    );

    if (!res.ok) {
      setUser(null);
      return { ok: false, res } as const;
    }

    try {
      const who = await apiFetch(`${import.meta.env.VITE_API_URL}/protected`, {
        method: 'GET',
        skipAuthRedirect: true,
      });
      if (!who.ok) {
        setUser(null);
        return { ok: false, res } as const;
      }

      const wj = await who.json();
      if (wj && wj.sub) {
        setUser({ email: wj.sub, role: wj.role });
        return { ok: true, subject: wj.sub, res } as const;
      }
    } catch (ee) {
      console.error('verifyOtp fetch protected error', ee);
      return { ok: false, res } as const;
    }

    return { ok: false, res } as const;
  };

  const subject = user ? user.email || user.sub || null : null;

  const signOut = async () => {
    setUser(null);
    try {
      await apiFetch(`${import.meta.env.VITE_API_URL}/auth/logout`, {
        method: 'POST',
      });
    } catch (e) {
      console.error('signOut error', e);
    }
  };

  return {
    user,
    setUser,
    initializing,
    requestOtp,
    verifyOtp,
    subject,
    role: user?.role ?? null,
    signOut,
  } as const;
}
