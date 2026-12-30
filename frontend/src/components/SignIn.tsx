import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { usePageTitle } from '../lib/usePageTitle';
import { RowOfBooks } from './Spines';
import ThemeToggle from './ThemeToggle';
import './SignIn.css';

interface SignInProps {
  /** Set when someone signed in here before; only the password is asked for. */
  resumeAs: string | null;
  /** Resolves to a message when sign-in fails, or null when it worked. */
  onSignIn: (username: string, password: string) => Promise<string | null>;
  onForget: () => void;
}

function SignIn({ resumeAs, onSignIn, onForget }: SignInProps) {
  usePageTitle('Sign in');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const passwordInput = useRef<HTMLInputElement>(null);
  const resuming = resumeAs !== null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    const problem = await onSignIn(resumeAs ?? username, password);
    if (problem === null) return; // This screen is already gone.
    setError(problem);
    setBusy(false);
    passwordInput.current?.focus();
  };

  return (
    <main className="sign-in">
      <div className="sign-in-case case" aria-hidden="true">
        {[11, 47, 82].map((seed) => (
          <div className="bay" key={seed}>
            <div className="niche">
              <RowOfBooks pile count={19} seed={seed} height={[68, 30]} width={[26, 34]} />
            </div>
            <div className="board" />
          </div>
        ))}
      </div>
      <div className="sign-in-side">
        <div className="sign-in-theme">
          <ThemeToggle />
        </div>
        <form className="slip" onSubmit={submit}>
          <h1>{resuming ? 'Welcome back' : 'Smart Bookstore'}</h1>
          {resuming ? (
            <p className="lead">
              Signed in here before as <b>{resumeAs}</b>. Enter your password to continue.
            </p>
          ) : (
            <p className="lead">Sign in to browse books and compare offers from every store.</p>
          )}
          {resuming ? (
            <input type="text" name="username" autoComplete="username" value={resumeAs} readOnly hidden />
          ) : (
            <label className="field">
              Username
              <input
                type="text"
                name="username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
              />
            </label>
          )}
          <label className="field">
            Password
            <input
              ref={passwordInput}
              type="password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoFocus={resuming}
              aria-invalid={error !== null}
              aria-describedby={error ? 'sign-in-error' : undefined}
            />
          </label>
          {error && (
            <p className="field-error" id="sign-in-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="btn btn-buy btn-wide" disabled={busy}>
            {busy ? 'Signing in' : resuming ? 'Continue' : 'Sign in'}
          </button>
          {resuming ? (
            <button type="button" className="btn btn-text" onClick={onForget}>
              Sign in as someone else
            </button>
          ) : (
            <div className="demo-accounts">
              <p>
                <b>Customer demo:</b> customer / password
              </p>
              <p>
                <b>Merchant demo:</b> merchant1 / password1
              </p>
            </div>
          )}
        </form>
      </div>
    </main>
  );
}

export default SignIn;
