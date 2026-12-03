import { z } from 'zod';

/**
 * A repo id is part of contract ids (`host:component:./ui#Button`) and may become a directory
 * name, so it cannot hold the separators ':' '#' '/', spaces, or start with '.' or '-'.
 */
export const REPO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export const repoIdSchema = z
  .string()
  .regex(
    REPO_ID_PATTERN,
    'must be 1 to 100 letters, digits, ".", "_" or "-", starting with a letter or digit',
  );
