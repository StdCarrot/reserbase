import type {
  AuthInteractionRenderer,
  AuthInteractionViewData,
} from "@reserbase/server";

function HiddenFields(props: Readonly<{
  view: AuthInteractionViewData;
}>) {
  return (
    <>
      <input name="csrfToken" type="hidden" value={props.view.csrfToken} />
      <input name="returnTo" type="hidden" value={props.view.returnTo} />
    </>
  );
}

function SignIn(props: Readonly<{ view: AuthInteractionViewData }>) {
  return (
    <>
      <form action={props.view.action} method="post">
        <HiddenFields view={props.view} />
        {props.view.interactionId === undefined ? null : (
          <input
            name="interaction"
            type="hidden"
            value={props.view.interactionId}
          />
        )}
        <label>
          Principal identifier
          <input
            autoComplete="username"
            autoFocus={props.view.errorCode !== undefined}
            maxLength={64}
            name="principalId"
            required
          />
        </label>
        <label>
          Organization identifier
          <input
            autoComplete="organization"
            maxLength={64}
            name="organizationId"
          />
        </label>
        <label>
          Password
          <input
            autoComplete="current-password"
            maxLength={1024}
            name="password"
            required
            type="password"
          />
        </label>
        <label>
          Authenticator or recovery code (if enrolled)
          <input
            autoComplete="one-time-code"
            maxLength={23}
            name="verificationCode"
          />
        </label>
        <button type="submit">Sign in</button>
      </form>
      {props.view.externalProviders.length === 0 ? null : (
        <nav aria-label="External identity providers">
          <ul>
            {props.view.externalProviders.map((provider) => (
              <li key={provider.id}>
                <a href={provider.href}>{provider.label}</a>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </>
  );
}

function PasswordReset(props: Readonly<{
  view: AuthInteractionViewData;
}>) {
  return (
    <form action={props.view.action} method="post">
      <HiddenFields view={props.view} />
      <label>
        New password
        <input
          autoComplete="new-password"
          maxLength={1024}
          minLength={12}
          name="password"
          required
          type="password"
        />
      </label>
      <button type="submit">Reset password</button>
    </form>
  );
}

function TotpEnrollment(props: Readonly<{
  view: AuthInteractionViewData;
}>) {
  if (props.view.recoveryCodes !== undefined) {
    return (
      <section aria-labelledby="recovery-codes-title">
        <h2 id="recovery-codes-title">Save your recovery codes</h2>
        <p>Each code can be used once. Store them outside this device.</p>
        <ol>
          {props.view.recoveryCodes.map((code) => (
            <li key={code}><code>{code}</code></li>
          ))}
        </ol>
      </section>
    );
  }
  if (props.view.enrollment === undefined) {
    return (
      <form action={props.view.action} method="post">
        <HiddenFields view={props.view} />
        <input name="intent" type="hidden" value="begin" />
        <label>
          Current authenticator or recovery code (if replacing)
          <input autoComplete="one-time-code" maxLength={23} name="accountProof" />
        </label>
        <button type="submit">Start authenticator setup</button>
      </form>
    );
  }
  return (
    <>
      <p>
        Add this key to your authenticator:
        {" "}
        <code>{props.view.enrollment.secret}</code>
      </p>
      <p><code>{props.view.enrollment.uri}</code></p>
      <form action={props.view.action} method="post">
        <HiddenFields view={props.view} />
        <input name="intent" type="hidden" value="confirm" />
        {props.view.enrollment.challenge === undefined ? null : (
          <input name="challenge" type="hidden" value={props.view.enrollment.challenge} />
        )}
        <label>
          Verification code
          <input
            autoComplete="one-time-code"
            inputMode="numeric"
            maxLength={8}
            name="code"
            required
          />
        </label>
        <button type="submit">Confirm authenticator</button>
      </form>
    </>
  );
}

function Recovery(props: Readonly<{ view: AuthInteractionViewData }>) {
  return (
    <form action={props.view.action} method="post">
      <HiddenFields view={props.view} />
      <label>
        Principal identifier
        <input
          autoComplete="username"
          maxLength={64}
          name="principalId"
          required
        />
      </label>
      <label>
        Organization identifier
        <input maxLength={64} name="organizationId" />
      </label>
      <label>
        Recovery code
        <input
          autoComplete="one-time-code"
          maxLength={128}
          name="code"
          required
        />
      </label>
      <button type="submit">Use recovery code</button>
    </form>
  );
}

function OAuthConsent(props: Readonly<{
  view: AuthInteractionViewData;
}>) {
  const oauth = props.view.oauth;
  if (oauth === undefined) {
    return <p role="alert">The authorization request is unavailable.</p>;
  }
  return (
    <>
      <p>
        <strong>{oauth.clientName}</strong>
        {" requests access to:"}
      </p>
      <ul>
        {oauth.scopes.map((scope) => <li key={scope}><code>{scope}</code></li>)}
      </ul>
      <form action={props.view.action} method="post">
        <HiddenFields view={props.view} />
        <input
          name="interaction"
          type="hidden"
          value={oauth.interactionId}
        />
        <button name="decision" type="submit" value="approve">Allow</button>
        <button name="decision" type="submit" value="deny">Deny</button>
      </form>
    </>
  );
}

export function AuthInteractionPage(props: Readonly<{
  view: AuthInteractionViewData;
}>) {
  return (
    <main data-reserbase-auth-interaction={props.view.kind}>
      <h1>{props.view.title}</h1>
      {props.view.errorCode === undefined
        ? null
        : <p role="alert">{props.view.errorCode}</p>}
      {props.view.kind === "SIGN_IN"
        ? <SignIn view={props.view} />
        : props.view.kind === "PASSWORD_RESET"
          ? <PasswordReset view={props.view} />
          : props.view.kind === "TOTP_ENROLLMENT"
            ? <TotpEnrollment view={props.view} />
            : props.view.kind === "RECOVERY"
              ? <Recovery view={props.view} />
              : <OAuthConsent view={props.view} />}
    </main>
  );
}

function html(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function hiddenFields(view: AuthInteractionViewData) {
  return `<input name="csrfToken" type="hidden" value="${
    html(view.csrfToken)
  }"><input name="returnTo" type="hidden" value="${
    html(view.returnTo)
  }">`;
}

function renderedInteraction(view: AuthInteractionViewData) {
  const common = hiddenFields(view);
  if (view.kind === "SIGN_IN") {
    const interaction = view.interactionId === undefined
      ? ""
      : `<input name="interaction" type="hidden" value="${
          html(view.interactionId)
        }">`;
    const providers = view.externalProviders.length === 0
      ? ""
      : `<nav aria-label="External identity providers"><ul>${
          view.externalProviders.map((provider) => (
            `<li><a href="${html(provider.href)}">${
              html(provider.label)
            }</a></li>`
          )).join("")
        }</ul></nav>`;
    const focus = view.errorCode === undefined ? "" : " autofocus";
    return `<form action="${html(view.action)}" method="post">${common}${
      interaction
    }<label>Principal identifier<input autocomplete="username"${focus} maxlength="64" name="principalId" required></label>`
      + '<label>Organization identifier<input autocomplete="organization" maxlength="64" name="organizationId"></label>'
      + '<label>Password<input autocomplete="current-password" maxlength="1024" name="password" required type="password"></label>'
      + '<label>Authenticator or recovery code (if enrolled)<input autocomplete="one-time-code" maxlength="23" name="verificationCode"></label>'
      + `<button type="submit">Sign in</button></form>${providers}`;
  }
  if (view.kind === "PASSWORD_RESET") {
    return `<form action="${html(view.action)}" method="post">${common}`
      + '<label>New password<input autocomplete="new-password" maxlength="1024" minlength="12" name="password" required type="password"></label>'
      + '<button type="submit">Reset password</button></form>';
  }
  if (view.kind === "RECOVERY") {
    return `<form action="${html(view.action)}" method="post">${common}`
      + '<label>Principal identifier<input autocomplete="username" maxlength="64" name="principalId" required></label>'
      + '<label>Organization identifier<input maxlength="64" name="organizationId"></label>'
      + '<label>Recovery code<input autocomplete="one-time-code" maxlength="128" name="code" required></label>'
      + '<button type="submit">Use recovery code</button></form>';
  }
  if (view.kind === "TOTP_ENROLLMENT") {
    if (view.recoveryCodes !== undefined) {
      return '<section aria-labelledby="recovery-codes-title">'
        + '<h2 id="recovery-codes-title">Save your recovery codes</h2>'
        + '<p>Each code can be used once. Store them outside this device.</p>'
        + `<ol>${view.recoveryCodes.map((code) => (
          `<li><code>${html(code)}</code></li>`
        )).join("")}</ol></section>`;
    }
    if (view.enrollment === undefined) {
      return `<form action="${html(view.action)}" method="post">${common}`
        + '<input name="intent" type="hidden" value="begin">'
        + '<label>Current authenticator or recovery code (if replacing)<input autocomplete="one-time-code" maxlength="23" name="accountProof"></label>'
        + '<button type="submit">Start authenticator setup</button></form>';
    }
    return `<p>Add this key to your authenticator: <code>${
      html(view.enrollment.secret)
    }</code></p><p><code>${html(view.enrollment.uri)}</code></p>`
      + `<form action="${html(view.action)}" method="post">${common}`
      + '<input name="intent" type="hidden" value="confirm">'
      + (view.enrollment.challenge === undefined ? "" :
        `<input name="challenge" type="hidden" value="${html(view.enrollment.challenge)}">`)
      + '<label>Verification code<input autocomplete="one-time-code" inputmode="numeric" maxlength="8" name="code" required></label>'
      + '<button type="submit">Confirm authenticator</button></form>';
  }
  if (view.oauth === undefined) {
    return '<p role="alert">The authorization request is unavailable.</p>';
  }
  return `<p><strong>${html(view.oauth.clientName)}</strong> requests access to:</p>`
    + `<ul>${view.oauth.scopes.map((scope) => (
      `<li><code>${html(scope)}</code></li>`
    )).join("")}</ul>`
    + `<form action="${html(view.action)}" method="post">${common}`
    + `<input name="interaction" type="hidden" value="${
      html(view.oauth.interactionId)
    }"><button name="decision" type="submit" value="approve">Allow</button>`
    + '<button name="decision" type="submit" value="deny">Deny</button></form>';
}

export function createNextAuthInteractionRenderer(): AuthInteractionRenderer {
  return Object.freeze({
    render(view: AuthInteractionViewData) {
      const error = view.errorCode === undefined
        ? ""
        : `<p role="alert">${html(view.errorCode)}</p>`;
      const document = '<!doctype html><html lang="en"><head>'
        + '<meta charset="utf-8">'
        + '<meta content="width=device-width, initial-scale=1" name="viewport">'
        + `<title>${html(view.title)}</title></head><body>`
        + `<main data-reserbase-auth-interaction="${html(view.kind)}">`
        + `<h1>${html(view.title)}</h1>${error}${renderedInteraction(view)}`
        + "</main></body></html>";
      return new Response(document, {
        headers: {
          "content-type": "text/html; charset=utf-8",
        },
      });
    },
  });
}
