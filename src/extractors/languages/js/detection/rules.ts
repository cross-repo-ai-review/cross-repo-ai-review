import type { DependencyRule, FileRule } from '../../../contracts/detection.js';
import { rule } from '../../../contracts/detection.js';

/**
 * npm dependency and file rules for stack detection. Data only: supporting a framework
 * is a new row. See docs/architecture/stack-detection-and-extractors.md.
 */
export const NPM_RULES: readonly DependencyRule[] = [
  // UI frameworks and meta-frameworks
  rule('react', ['react']),
  rule('preact', ['react']),
  rule('react-native', ['react']),
  rule('next', ['react', 'http-node']),
  rule(['@remix-run/react', '@react-router/dev'], ['react', 'http-node'], { label: 'remix' }),
  rule('vue', ['vue']),
  rule('nuxt', ['vue', 'http-node']),
  rule('@angular/core', ['angular'], { label: 'angular' }),
  // AngularJS 1.x (npm `angular`) is a different framework: detected, unsupported in v1.
  rule('angular', [], { label: 'angularjs' }),
  rule('svelte', ['svelte']),
  rule('@sveltejs/kit', ['svelte', 'http-node'], { label: 'sveltekit' }),
  rule('astro', ['http-node']),
  rule('lit', ['web-components']),
  rule('@stencil/core', ['web-components'], { label: 'stencil' }),
  rule('solid-js', []),
  rule('@builder.io/qwik', [], { label: 'qwik' }),
  rule(
    ['single-spa', 'single-spa-react', 'single-spa-vue', 'single-spa-angular'],
    ['micro-frontend-runtime'],
    {
      label: 'single-spa',
    },
  ),
  // Bundlers
  rule('@rsbuild/core', [], { kind: 'bundler', label: 'rsbuild', priority: 60 }),
  rule('@rspack/core', [], { kind: 'bundler', label: 'rspack', priority: 50 }),
  rule('vite', [], { kind: 'bundler', priority: 40 }),
  rule('webpack', [], { kind: 'bundler', priority: 30 }),
  rule(['@angular-devkit/build-angular', '@angular/build'], [], {
    kind: 'bundler',
    label: 'angular-cli',
    priority: 35,
  }),
  rule('parcel', [], { kind: 'bundler', priority: 20 }),
  rule('rollup', [], { kind: 'bundler', priority: 10 }),
  // Module Federation and other micro-frontend wiring
  rule('@module-federation/vite', ['module-federation'], { kind: 'federation' }),
  rule('@originjs/vite-plugin-federation', ['module-federation'], { kind: 'federation' }),
  rule('@module-federation/enhanced', ['module-federation'], { kind: 'federation' }),
  rule('@module-federation/runtime', ['module-federation'], { kind: 'federation' }),
  rule('@module-federation/nextjs-mf', ['module-federation'], { kind: 'federation' }),
  rule('@module-federation/rsbuild-plugin', ['module-federation'], { kind: 'federation' }),
  rule('@angular-architects/module-federation', ['module-federation'], { kind: 'federation' }),
  rule(
    ['@angular-architects/native-federation', '@softarc/native-federation'],
    ['module-federation'],
    {
      kind: 'federation',
    },
  ),
  // Node.js services
  rule(
    [
      'express',
      'fastify',
      'koa',
      '@koa/router',
      'koa-router',
      '@hapi/hapi',
      'hono',
      'h3',
      'nitropack',
    ],
    ['http-node'],
  ),
  rule('@nestjs/core', ['http-node'], { label: 'nestjs' }),
  rule('@vercel/node', ['http-node'], { label: 'vercel' }),
  rule('@netlify/functions', ['http-node'], { label: 'netlify' }),
  rule('@trpc/server', ['trpc'], { label: 'trpc' }),
  rule(['@trpc/client', '@trpc/react-query'], ['trpc'], { label: 'trpc-client' }),
  rule(
    ['graphql', '@apollo/server', 'apollo-server', 'type-graphql', '@nestjs/graphql'],
    ['graphql'],
  ),
  rule(['@apollo/client', 'urql', 'graphql-request', 'graphql-tag'], ['graphql']),
  rule(
    [
      'axios',
      'ky',
      'got',
      'ofetch',
      'superagent',
      '@reduxjs/toolkit',
      'swr',
      '@tanstack/react-query',
    ],
    ['http-client'],
  ),
  rule(
    [
      'openapi-typescript',
      'orval',
      '@openapitools/openapi-generator-cli',
      'swagger-jsdoc',
      '@nestjs/swagger',
    ],
    ['openapi'],
  ),
  rule(
    [
      'kafkajs',
      '@confluentinc/kafka-javascript',
      'amqplib',
      'amqp-connection-manager',
      '@aws-sdk/client-sns',
      '@aws-sdk/client-sqs',
      'sqs-consumer',
      '@aws-sdk/client-eventbridge',
      '@google-cloud/pubsub',
      '@azure/service-bus',
      'nats',
      'bullmq',
      'ioredis',
      'redis',
    ],
    ['events'],
  ),
  rule(
    [
      'prisma',
      '@prisma/client',
      'knex',
      'typeorm',
      'sequelize',
      'drizzle-orm',
      '@mikro-orm/core',
      'mongoose',
      'pg',
      'mysql2',
      'better-sqlite3',
      'kysely',
    ],
    ['db-schema'],
  ),
  rule(['redux', 'zustand', 'pinia', '@ngrx/store'], ['browser-shared-state']),
];

export const JS_FILE_RULES: readonly FileRule[] = [
  { pattern: /^vite\.config\.[cm]?[jt]s$/, label: 'vite', kind: 'bundler', extractors: [] },
  { pattern: /^webpack\.config\.[cm]?[jt]s$/, label: 'webpack', kind: 'bundler', extractors: [] },
  { pattern: /^rspack\.config\.[cm]?[jt]s$/, label: 'rspack', kind: 'bundler', extractors: [] },
  { pattern: /^rsbuild\.config\.[cm]?[jt]s$/, label: 'rsbuild', kind: 'bundler', extractors: [] },
  { pattern: /^angular\.json$/, label: 'angular', kind: 'framework', extractors: ['angular'] },
  { pattern: /^nest-cli\.json$/, label: 'nestjs', kind: 'framework', extractors: ['http-node'] },
  { pattern: /^schema\.prisma$/, label: 'prisma', kind: 'framework', extractors: ['db-schema'] },
  { pattern: /\.vue$/, label: 'vue', kind: 'framework', extractors: ['vue'] },
  { pattern: /\.svelte$/, label: 'svelte', kind: 'framework', extractors: ['svelte'] },
  { pattern: /\.astro$/, label: 'astro', kind: 'framework', extractors: ['http-node'] },
];

/** Bundler config files whose text reveals a built-in Module Federation plugin. */
export const FEDERATION_CONFIG = /^(webpack|rspack|rsbuild)\.config\.[cm]?[jt]s$/;
export const FEDERATION_MARKER = /ModuleFederationPlugin|pluginModuleFederation/;
