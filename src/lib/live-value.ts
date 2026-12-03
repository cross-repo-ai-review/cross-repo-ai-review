/**
 * A value that is either fixed or read again each time it is used. A setting an admin can change
 * while the hub runs is passed as a function, and the code that uses it calls `read` at the moment
 * of use, so a change applies to the next job without a restart.
 */
export type Live<T> = T | (() => T);

export function read<T extends number | string | boolean>(value: Live<T>): T {
  return typeof value === 'function' ? value() : value;
}
