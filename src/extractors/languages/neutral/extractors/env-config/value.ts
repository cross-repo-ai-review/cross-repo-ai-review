/**
 * Values go into the brain, which many people can read, so only what is safe to keep is kept:
 * a URL or a host with a port (with any credentials in it removed), or a port number. Anything
 * else, and every variable whose name suggests a secret, is recorded as defined with no value.
 * That is all the linker needs to find which service a base URL points at.
 */
const SECRET_NAME =
  /(?:SECRET|TOKEN|PASSW(?:OR)?D|PASSWD|PRIVATE|CREDENTIAL|API[_-]?KEY|ACCESS[_-]?KEY|AUTH|SALT|SIGNING|CERT|DSN)/i;
const URL_VALUE = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i;
const HOST_PORT = /^[\w.-]+:\d{2,5}$/;
const MAX_VALUE = 300;

/** `${VAR:-default}` and `${VAR-default}` give the default, `${VAR}` and `$VAR` give nothing. */
function unwrap(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^(['"])(.*)\1$/, '$2');
  const substitution = /^\$\{[A-Za-z_]\w*(?::?-([^}]*))?\}$/.exec(trimmed);
  if (substitution !== null) return substitution[1];
  return trimmed.includes('$') ? undefined : trimmed;
}

/** The value to record for a variable, or `undefined` when it must not be recorded. */
export function safeValue(name: string, raw: string | undefined): string | undefined {
  if (raw === undefined || SECRET_NAME.test(name)) return undefined;
  const value = unwrap(raw);
  if (value === undefined || value === '' || value.length > MAX_VALUE) return undefined;
  if (URL_VALUE.test(value)) return withoutCredentials(value);
  if (HOST_PORT.test(value)) return value;
  return /(?:^|_)PORT$/i.test(name) && /^\d{2,5}$/.test(value) ? value : undefined;
}

function withoutCredentials(url: string): string | undefined {
  // `user:pass@host` must never be stored, a query string can carry a token too.
  const bare = url.replace(/[?#].*$/, '');
  return bare.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');
}
