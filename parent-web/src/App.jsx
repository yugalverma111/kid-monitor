import React, { useEffect, useState } from 'react';
import { apiRequest, getToken, setToken } from './api';
import LoginView from './components/LoginView';
import DashboardView from './components/DashboardView';

export default function App() {
  const [dark, setDark] = useState(() => {
    try {
      return localStorage.getItem('km_theme') === 'dark';
    } catch {
      return false;
    }
  });

  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    if (dark) root.classList.add('dark');
    else root.classList.remove('dark');
    try {
      localStorage.setItem('km_theme', dark ? 'dark' : 'light');
    } catch {
      // Ignore
    }
  }, [dark]);

  useEffect(() => {
    const token = getToken();
    if (!token) {
      setAuthReady(true);
      return;
    }
    apiRequest('/api/auth/me')
      .then((data) => {
        setUser(data.user || null);
      })
      .catch(() => {
        setToken('');
        setUser(null);
      })
      .finally(() => setAuthReady(true));
  }, []);

  async function handleSignOut() {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // Ignore
    }
    setToken('');
    setUser(null);
  }

  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 dark:bg-slate-950">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
      </div>
    );
  }

  if (!user) {
    return (
      <LoginView
        dark={dark}
        onToggleTheme={() => setDark((d) => !d)}
        onAuthenticated={(authUser, token) => {
          setToken(token);
          setUser(authUser);
        }}
      />
    );
  }

  return (
    <DashboardView
      user={user}
      dark={dark}
      onToggleTheme={() => setDark((d) => !d)}
      onSignOut={handleSignOut}
    />
  );
}
