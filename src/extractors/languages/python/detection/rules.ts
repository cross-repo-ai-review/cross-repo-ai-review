import type { DependencyRule, FileRule } from '../../../contracts/detection.js';
import { rule } from '../../../contracts/detection.js';

/** Python distribution names, normalised (lower case, `_` and `.` as `-`, PEP 503). */
export const PYTHON_RULES: readonly DependencyRule[] = [
  rule(
    [
      'fastapi',
      'flask',
      'django',
      'djangorestframework',
      'starlette',
      'litestar',
      'aiohttp',
      'sanic',
    ],
    ['http-python'],
  ),
  rule(['requests', 'httpx'], ['http-client']),
  rule(['strawberry-graphql', 'graphene'], ['graphql']),
  rule(
    [
      'kafka-python',
      'aiokafka',
      'confluent-kafka',
      'pika',
      'aio-pika',
      'boto3',
      'google-cloud-pubsub',
      'azure-servicebus',
      'nats-py',
      'celery',
      'redis',
    ],
    ['events'],
  ),
  rule(
    [
      'sqlalchemy',
      'alembic',
      'psycopg',
      'psycopg2',
      'psycopg2-binary',
      'asyncpg',
      'peewee',
      'tortoise-orm',
    ],
    ['db-schema'],
  ),
  rule('pydantic-settings', ['env-config']),
];

export const PYTHON_FILE_RULES: readonly FileRule[] = [
  {
    pattern: /^manage\.py$/,
    label: 'django',
    kind: 'framework',
    extractors: ['http-python', 'db-schema'],
  },
  { pattern: /^alembic\.ini$/, label: 'alembic', kind: 'framework', extractors: ['db-schema'] },
];
