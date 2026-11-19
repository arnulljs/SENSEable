// pages/LoginPage.jsx — Sign-in screen.
// Validates against AuthContext's mock user store today; the only thing
// that changes when a real backend exists is what happens inside
// `login()` in AuthContext.jsx — this component doesn't need to change.
import { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import AuthBrandPanel from '../components/AuthBrandPanel';

// Seeded accounts (see mockData.js) — surfaced here so the prototype can
// be evaluated end-to-end (all three role/org combinations) without
// anyone having to read the source to find working credentials.
const DEMO_ACCOUNTS = [
  { label: 'Designer \u00b7 AquaTech Hatchery Corp',      email: 'mariz@aquatech.ph', password: 'designer123' },
  { label: 'Operator \u00b7 AquaTech Hatchery Corp',      email: 'jay@aquatech.ph',   password: 'operator123' },
  { label: 'Designer \u00b7 Lapu-Lapu Bay Aquafarms',     email: 'dane@llba.ph',      password: 'designer123' },
];

export default function LoginPage({ onSwitchToSignup }) {
  const { login, authLoading, requestPasswordReset, localLogin, loginLocal } = useAuth();
  const [localOrg, setLocalOrg] = useState('');
  const [localPw, setLocalPw] = useState('');
  const [resetMode, setResetMode] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  const [email, setEmail]       = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw]     = useState(false);
  const [error, setError]       = useState(null);
  const [showDemo, setShowDemo] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError(null);
    const res = await login(email, password);
    if (!res.ok) setError(res.error);
  }

  async function handleLocal(e) {
    e.preventDefault();
    setError(null);
    const res = await loginLocal(localOrg || localLogin.orgs[0]?.slug, localPw);
    if (!res.ok) setError(res.error);
  }

  async function handleReset(e) {
    e.preventDefault();
    setError(null);
    const res = await requestPasswordReset(email);
    if (!res.ok) { setError(res.error); return; }
    setResetSent(true);
  }

  if (resetMode) {
    return (
      <div className="auth-shell">
        <AuthBrandPanel />
        <div className="auth-form-panel">
          <div className="auth-form-card">
            <h1 className="auth-title">Reset your password</h1>
            <p className="auth-subtitle">Enter your account&rsquo;s email and we&rsquo;ll send you a link to choose a new password.</p>
            {error && <div className="auth-error">{error}</div>}
            {resetSent ? (
              <div className="auth-success">
                If an account exists for <strong>{email}</strong>, a reset link is on its way. Check your inbox
                (and spam). The link works once and expires after an hour.
              </div>
            ) : (
              <form onSubmit={handleReset}>
                <label className="auth-label" htmlFor="reset-email">Email</label>
                <input id="reset-email" className="input-field" type="email" autoComplete="email"
                  placeholder="you@organization.ph" value={email} onChange={e => setEmail(e.target.value)} required />
                <button className="btn-primary auth-submit-btn" type="submit">Send reset link</button>
              </form>
            )}
            <div className="auth-switch">
              <button type="button" className="auth-switch-link"
                onClick={() => { setResetMode(false); setResetSent(false); setError(null); }}>
                Back to sign in
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  function fillDemo(acc) {
    setEmail(acc.email);
    setPassword(acc.password);
    setError(null);
  }

  return (
    <div className="auth-shell">
      <AuthBrandPanel />

      <div className="auth-form-panel">
        <div className="auth-form-card">
          <h1 className="auth-title">Sign in</h1>
          <p className="auth-subtitle">Monitor and manage your organization&rsquo;s sensor network.</p>

          {error && <div className="auth-error">{error}</div>}

          {localLogin.enabled && (
            <form onSubmit={handleLocal} style={{ marginBottom: 20, paddingBottom: 16, borderBottom: '1px solid var(--border)' }}>
              <p className="auth-subtitle" style={{ marginTop: 0 }}>
                <strong>On-site sign-in</strong>: works without internet, on this server only.
              </p>
              <label className="auth-label" htmlFor="local-org">Organization</label>
              <select id="local-org" className="input-field" value={localOrg || localLogin.orgs[0]?.slug || ''}
                onChange={e => setLocalOrg(e.target.value)}>
                {localLogin.orgs.map(o => <option key={o.slug} value={o.slug}>{o.name}</option>)}
              </select>
              <label className="auth-label" htmlFor="local-pw" style={{ marginTop: 12 }}>On-site password</label>
              <input id="local-pw" className="input-field" type="password" autoComplete="off"
                value={localPw} onChange={e => setLocalPw(e.target.value)} required />
              <button className="btn-primary auth-submit-btn" type="submit">Sign in on site</button>
            </form>
          )}

          <form onSubmit={handleSubmit}>
            <label className="auth-label" htmlFor="login-email">Email</label>
            <input
              id="login-email"
              className="input-field" type="email" autoComplete="email"
              placeholder="you@organization.ph"
              value={email} onChange={e => setEmail(e.target.value)} required
            />

            <label className="auth-label" htmlFor="login-pw" style={{ marginTop: 12 }}>Password</label>
            <div className="auth-password-row">
              <input
                id="login-pw"
                className="input-field" type={showPw ? 'text' : 'password'} autoComplete="current-password"
                placeholder="••••••••"
                value={password} onChange={e => setPassword(e.target.value)} required
              />
              <button type="button" className="auth-pw-toggle" onClick={() => setShowPw(s => !s)}>
                {showPw ? 'Hide' : 'Show'}
              </button>
            </div>

            <button className="btn-primary auth-submit-btn" type="submit" disabled={authLoading}>
              {authLoading ? 'Signing in\u2026' : 'Sign in'}
            </button>
          </form>

          <button type="button" className="auth-link-btn" onClick={() => { setResetMode(true); setError(null); }}>
            Forgot password?
          </button>

          <button type="button" className="auth-link-btn" onClick={() => setShowDemo(s => !s)}>
            {showDemo ? 'Hide demo accounts' : 'Try a demo account'}
          </button>
          {showDemo && (
            <div className="auth-demo-list">
              {DEMO_ACCOUNTS.map(acc => (
                <button key={acc.email} type="button" className="auth-demo-item" onClick={() => fillDemo(acc)}>
                  <span>{acc.label}</span>
                  <span className="auth-demo-email">{acc.email}</span>
                </button>
              ))}
            </div>
          )}

          <div className="auth-switch">
            Don&rsquo;t have an organization yet?{' '}
            <button type="button" className="auth-switch-link" onClick={onSwitchToSignup}>
              Create an account
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
