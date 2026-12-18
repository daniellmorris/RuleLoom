import React, { useEffect, useState } from 'react';
import { managementRequest, ServerAccessRequired } from './api';
import './operations.css';

export default function AdminEntry({ children }: {
  children: (onSignedOut: () => void) => React.ReactNode;
}): React.ReactElement {
  const [access, setAccess] = useState<'checking' | 'login' | 'ready'>('checking');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    managementRequest<{ admin: boolean; signedIn: boolean }>('/auth/session', '', { signal: controller.signal })
      .then((session) => {
        if (controller.signal.aborted) return;
        const requiresLogin = session.admin && !session.signedIn;
        setAccess(requiresLogin ? 'login' : 'ready');
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        // The static editor and older servers can open without an admin session endpoint.
        setAccess('ready');
      });
    return () => controller.abort();
  }, []);

  async function signIn(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await managementRequest('/auth/login', '', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      const session = await managementRequest<{ signedIn: boolean }>('/auth/session', '');
      if (!session.signedIn) throw new Error('The browser did not accept the session cookie. Open RuleLoom over HTTPS.');
      setAccess('ready');
    } catch (cause) {
      setError(cause instanceof ServerAccessRequired ? 'Invalid username or password.' : (cause as Error).message);
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

  if (access === 'checking') return <p role="status">Checking sign-in…</p>;
  if (access === 'ready') return <>{children(() => setAccess('login'))}</>;
  return (
    <main className="operations-page admin-entry">
      <form className="panel stack" onSubmit={(event) => void signIn(event)}>
        <h1>Sign in to RuleLoom</h1>
        <label>Username<input className="input" autoComplete="username" value={username}
          onChange={(event) => setUsername(event.target.value)} required /></label>
        <label>Password<input className="input" type="password" autoComplete="current-password" value={password}
          onChange={(event) => setPassword(event.target.value)} required /></label>
        {error && <p role="alert" className="operations-error">{error}</p>}
        <button className="button" type="submit" disabled={busy || !username.trim() || !password}>Sign in</button>
      </form>
    </main>
  );
}
