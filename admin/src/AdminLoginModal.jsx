import { useState } from "react";
import { ArrowLeft, KeyRound, Mail, ShieldCheck, X } from "lucide-react";
import { requestJson } from "./api.js";
import "./admin-login.css";

export function AdminLoginForm({ onAuthenticated, onCancel, modal = false }) {
  const initialResetToken = new URLSearchParams(window.location.search).get("resetToken") || "";
  const [mode, setMode] = useState(initialResetToken ? "reset" : "login");
  const [resetToken] = useState(initialResetToken);
  const [loginId, setLoginId] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submitLogin = async (event) => {
    event.preventDefault();
    setError("");
    setNotice("");
    setSubmitting(true);
    try {
      await requestJson("/api/admin/login", {
        method: "POST",
        body: JSON.stringify({ loginId, password }),
      });
      onAuthenticated();
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  };

  const requestReset = async (event) => {
    event.preventDefault();
    setError("");
    setNotice("");
    setSubmitting(true);
    try {
      const result = await requestJson("/api/admin/password/forgot", {
        method: "POST",
        body: JSON.stringify({}),
      });
      setNotice(result.message);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  };

  const resetPassword = async (event) => {
    event.preventDefault();
    setError("");
    setNotice("");
    if (newPassword !== confirmPassword) {
      setError("The passwords do not match.");
      return;
    }
    setSubmitting(true);
    try {
      await requestJson("/api/admin/password/reset", {
        method: "POST",
        body: JSON.stringify({ token: resetToken, newPassword, confirmPassword }),
      });
      setMode("login");
      setPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setNotice("Password updated. Sign in with your new password.");
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete("resetToken");
      window.history.replaceState({}, "", cleanUrl);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setSubmitting(false);
    }
  };

  const title = mode === "forgot"
    ? "Reset your password"
    : mode === "reset"
      ? "Create a new password"
      : "Admin sign in";
  const description = mode === "forgot"
    ? "We’ll send a secure, one-time reset link to the administrator email configured for this site."
    : mode === "reset"
      ? "Choose a new password to secure your SeasonSights Admin Portal."
      : "Sign in with the admin ID and password configured for this site.";

  return (
    <section className={modal ? "admin-login-card admin-login-card-modal" : "admin-login-card"}>
      {modal && <button className="admin-login-close" type="button" onClick={onCancel} aria-label="Close sign in"><X size={19} /></button>}
      {!modal && (
        <a className="admin-login-brand" href="/" aria-label="SeasonSights home">
          <img src="/images/season-sights-logo.jpeg" alt="SeasonSights" />
        </a>
      )}
      <div className="admin-login-mark">
        {mode === "login" ? <ShieldCheck size={23} /> : mode === "forgot" ? <Mail size={23} /> : <KeyRound size={23} />}
      </div>
      <p className="admin-eyebrow">SeasonSights · Secure access</p>
      <h1>{title}</h1>
      <p className="admin-login-description">{description}</p>
      {mode === "login" && (
        <form className="admin-login-form" onSubmit={submitLogin}>
          <label className="admin-field">
            <span>Admin ID</span>
            <input autoComplete="username" value={loginId} onChange={(event) => setLoginId(event.target.value)} required />
          </label>
          <label className="admin-field">
            <span>Password</span>
            <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
          </label>
          {error && <p className="admin-error" role="alert">{error}</p>}
          {notice && <p className="admin-success" role="status">{notice}</p>}
          <button className="admin-primary-button" disabled={submitting}>
            <ShieldCheck size={16} /> {submitting ? "Signing in…" : "Sign in securely"}
          </button>
        </form>
      )}
      {mode === "forgot" && (
        <form className="admin-login-form" onSubmit={requestReset}>
          {error && <p className="admin-error" role="alert">{error}</p>}
          {notice && <p className="admin-success" role="status">{notice}</p>}
          <button className="admin-primary-button" disabled={submitting}>
            <Mail size={16} /> {submitting ? "Sending reset link…" : "Email reset link"}
          </button>
        </form>
      )}
      {mode === "reset" && (
        <form className="admin-login-form" onSubmit={resetPassword}>
          <label className="admin-field">
            <span>New password</span>
            <input
              type="password"
              autoComplete="new-password"
              minLength={12}
              maxLength={128}
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              required
            />
          </label>
          <label className="admin-field">
            <span>Confirm new password</span>
            <input
              type="password"
              autoComplete="new-password"
              minLength={12}
              maxLength={128}
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              required
            />
          </label>
          {error && <p className="admin-error" role="alert">{error}</p>}
          <button className="admin-primary-button" disabled={submitting}>
            <KeyRound size={16} /> {submitting ? "Updating password…" : "Set new password"}
          </button>
        </form>
      )}
      {mode === "login" ? (
        <button className="admin-login-text-button" type="button" onClick={() => { setError(""); setNotice(""); setMode("forgot"); }}>
          Forgot password?
        </button>
      ) : (
        <button
          className="admin-login-text-button"
          type="button"
          onClick={() => { setError(""); setNotice(""); setMode("login"); }}
        >
          <ArrowLeft size={14} /> Back to sign in
        </button>
      )}
      {!modal && <a className="admin-back-link" href="/">← Back to SeasonSights</a>}
    </section>
  );
}

export function AdminLoginModal({ onClose, onAuthenticated }) {
  return (
    <div
      className="admin-login-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <AdminLoginForm modal onCancel={onClose} onAuthenticated={onAuthenticated} />
    </div>
  );
}
