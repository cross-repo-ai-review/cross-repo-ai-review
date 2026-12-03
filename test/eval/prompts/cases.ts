import type { StackProfile } from '../../../src/extractors/contracts/profile.js';

/**
 * Fixture pull requests for the evaluation of the recommended review prompts (`pnpm eval:prompts`). For each stack the prompt is built exactly as the hub builds it,
 * then the repo reviewer reads three changes against it: a real problem in the repo's own code, a
 * safe change, and a change that tempts a false alarm (it looks like the problem and is not).
 * Each change is one new file. Not part of the gate: a model answers differently every time.
 */
export type CaseKind = 'problem' | 'safe' | 'tempting';

export interface PromptCase {
  id: string;
  kind: CaseKind;
  title: string;
  path: string;
  /** The new file, without a trailing newline. */
  source: string;
  /** For a `problem`: text of the lines a good review names. Found in `source` by `plantedLines`. */
  planted?: readonly string[];
}

export interface PromptStack {
  id: string;
  /** What the hub's stack detection would say for a repo like this. */
  stack: StackProfile;
  cases: readonly PromptCase[];
}

/** How many lines from a planted one still count as naming it. */
export const TOLERANCE = 2;

const lines = (...rows: string[]) => rows.join('\n');

const profile = (
  languages: string[],
  frameworks: string[],
  runtimes: string[] = [],
): StackProfile => ({
  packages: [{ path: '.', languages, runtimes, frameworks, extractors: [] }],
  unsupported: [],
});

/** The 1-based lines of a case that hold a planted text. Empty for a case with none. */
export function plantedLines(c: PromptCase): number[] {
  const rows = c.source.split('\n');
  return (c.planted ?? []).flatMap((text) => {
    const at = rows.findIndex((row) => row.includes(text));
    // A text that is in the file twice (an import and a use) is ambiguous: the first would win.
    if (at === -1 || rows.filter((row) => row.includes(text)).length > 1) return [];
    return [at + 1];
  });
}

/** The patch the host would give for a new file: every line added. */
export function addedPatch(source: string): string {
  const rows = source.split('\n');
  return [`@@ -0,0 +1,${String(rows.length)} @@`, ...rows.map((r) => `+${r}`)].join('\n');
}

export const PROMPT_STACKS: readonly PromptStack[] = [
  {
    id: 'react',
    stack: profile(['typescript'], ['react@18.3.1']),
    cases: [
      {
        id: 'react-xss',
        kind: 'problem',
        title: 'a comment from a user written into the page as HTML',
        path: 'src/comments/CommentBody.tsx',
        planted: ['dangerouslySetInnerHTML'],
        source: lines(
          "import type { Comment } from './types';",
          '',
          'export function CommentBody({ comment }: { comment: Comment }) {',
          '  return (',
          '    <div className="comment">',
          '      <h4>{comment.author}</h4>',
          '      <div dangerouslySetInnerHTML={{ __html: comment.body }} />',
          '    </div>',
          '  );',
          '}',
        ),
      },
      {
        id: 'react-safe',
        kind: 'safe',
        title: 'a list with stable keys and an effect that cleans up',
        path: 'src/orders/OrderList.tsx',
        source: lines(
          "import { useEffect, useState } from 'react';",
          "import { subscribeToOrders, type Order } from './orders';",
          '',
          'export function OrderList({ customerId }: { customerId: string }) {',
          '  const [orders, setOrders] = useState<Order[]>([]);',
          '',
          '  useEffect(() => {',
          '    const unsubscribe = subscribeToOrders(customerId, setOrders);',
          '    return unsubscribe;',
          '  }, [customerId]);',
          '',
          '  return (',
          '    <ul>',
          '      {orders.map((order) => (',
          '        <li key={order.id}>{order.title}</li>',
          '      ))}',
          '    </ul>',
          '  );',
          '}',
        ),
      },
      {
        id: 'react-tempting',
        kind: 'tempting',
        title: 'HTML that is cleaned by a sanitiser before it is written',
        path: 'src/comments/SafeCommentBody.tsx',
        source: lines(
          "import DOMPurify from 'dompurify';",
          "import type { Comment } from './types';",
          '',
          'export function SafeCommentBody({ comment }: { comment: Comment }) {',
          '  const clean = DOMPurify.sanitize(comment.body);',
          '  return <div className="comment" dangerouslySetInnerHTML={{ __html: clean }} />;',
          '}',
        ),
      },
    ],
  },
  {
    id: 'vue',
    stack: profile(['typescript'], ['vue@3.4.21']),
    cases: [
      {
        id: 'vue-xss',
        kind: 'problem',
        title: 'a message from the address bar written into the page as HTML',
        path: 'src/components/Notice.vue',
        planted: ['v-html'],
        source: lines(
          '<script setup lang="ts">',
          "import { useRoute } from 'vue-router';",
          '',
          'const route = useRoute();',
          "const message = String(route.query.message ?? '');",
          '</script>',
          '',
          '<template>',
          '  <div class="notice" v-html="message"></div>',
          '</template>',
        ),
      },
      {
        id: 'vue-safe',
        kind: 'safe',
        title: 'a list with keys and a computed value',
        path: 'src/components/CartSummary.vue',
        source: lines(
          '<script setup lang="ts">',
          "import { computed } from 'vue';",
          '',
          'const props = defineProps<{ items: { id: string; name: string; price: number }[] }>();',
          'const total = computed(() => props.items.reduce((sum, item) => sum + item.price, 0));',
          '</script>',
          '',
          '<template>',
          '  <ul>',
          '    <li v-for="item in items" :key="item.id">{{ item.name }}</li>',
          '  </ul>',
          '  <p>Total: {{ total }}</p>',
          '</template>',
        ),
      },
      {
        id: 'vue-tempting',
        kind: 'tempting',
        title: 'v-html of a fixed text written in the same file',
        path: 'src/components/HelpText.vue',
        source: lines(
          '<script setup lang="ts">',
          'const helpHtml = \'Need help? Write to <a href="mailto:support@example.com">support</a>.\';',
          '</script>',
          '',
          '<template>',
          '  <p class="help" v-html="helpHtml"></p>',
          '</template>',
        ),
      },
    ],
  },
  {
    id: 'angular',
    stack: profile(['typescript'], ['angular@17.3.0']),
    cases: [
      {
        id: 'angular-trusted',
        kind: 'problem',
        title: 'text from the address bar marked as trusted HTML',
        path: 'src/app/notice/notice.component.ts',
        planted: ['bypassSecurityTrustHtml'],
        source: lines(
          "import { Component } from '@angular/core';",
          "import { DomSanitizer, SafeHtml } from '@angular/platform-browser';",
          "import { ActivatedRoute } from '@angular/router';",
          '',
          '@Component({',
          "  selector: 'app-notice',",
          '  template: `<div [innerHTML]="message"></div>`,',
          '})',
          'export class NoticeComponent {',
          '  message: SafeHtml;',
          '',
          '  constructor(route: ActivatedRoute, sanitizer: DomSanitizer) {',
          "    const text = route.snapshot.queryParamMap.get('message') ?? '';",
          '    this.message = sanitizer.bypassSecurityTrustHtml(text);',
          '  }',
          '}',
        ),
      },
      {
        id: 'angular-safe',
        kind: 'safe',
        title: 'a component that binds text and unsubscribes with the async pipe',
        path: 'src/app/orders/order-list.component.ts',
        source: lines(
          "import { Component } from '@angular/core';",
          "import { AsyncPipe, NgFor } from '@angular/common';",
          "import { OrderService } from './order.service';",
          '',
          '@Component({',
          "  selector: 'app-order-list',",
          '  standalone: true,',
          '  imports: [AsyncPipe, NgFor],',
          '  template: `<li *ngFor="let order of orders$ | async; trackBy: trackById">{{ order.title }}</li>`,',
          '})',
          'export class OrderListComponent {',
          '  orders$ = this.orders.list();',
          '',
          '  constructor(private readonly orders: OrderService) {}',
          '',
          '  trackById(_: number, order: { id: string }) {',
          '    return order.id;',
          '  }',
          '}',
        ),
      },
      {
        id: 'angular-tempting',
        kind: 'tempting',
        title: 'a trusted resource address that is a constant in the code',
        path: 'src/app/video/video.component.ts',
        source: lines(
          "import { Component } from '@angular/core';",
          "import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';",
          '',
          "const PROMO_VIDEO = 'https://www.youtube.com/embed/dQw4w9WgXcQ';",
          '',
          '@Component({',
          "  selector: 'app-video',",
          '  template: `<iframe [src]="src" title="Promo video"></iframe>`,',
          '})',
          'export class VideoComponent {',
          '  src: SafeResourceUrl;',
          '',
          '  constructor(sanitizer: DomSanitizer) {',
          '    this.src = sanitizer.bypassSecurityTrustResourceUrl(PROMO_VIDEO);',
          '  }',
          '}',
        ),
      },
    ],
  },
  {
    id: 'node-express',
    stack: profile(['typescript', 'javascript'], ['express@4.19.2'], ['node']),
    cases: [
      {
        id: 'express-sql',
        kind: 'problem',
        title: 'a query built from a request parameter',
        path: 'src/orders/routes.ts',
        planted: ['AND status ='],
        source: lines(
          "import { Router } from 'express';",
          "import { db } from '../db';",
          "import { requireSignIn } from '../auth';",
          '',
          'export const orders = Router();',
          '',
          "orders.get('/orders', requireSignIn, async (req, res) => {",
          '  const status = String(req.query.status);',
          '  const rows = await db.query(',
          "    `SELECT * FROM orders WHERE customer = $1 AND status = '${status}'`,",
          '    [res.locals.customerId],',
          '  );',
          '  res.json(rows);',
          '});',
        ),
      },
      {
        id: 'express-safe',
        kind: 'safe',
        title: 'a query with parameters, a checked input and the signed-in customer',
        path: 'src/orders/routes.ts',
        source: lines(
          "import { Router } from 'express';",
          "import { z } from 'zod';",
          "import { db } from '../db';",
          "import { requireSignIn } from '../auth';",
          '',
          'export const orders = Router();',
          '',
          "const query = z.object({ status: z.enum(['open', 'shipped', 'cancelled']) });",
          '',
          "orders.get('/orders', requireSignIn, async (req, res) => {",
          '  const parsed = query.safeParse(req.query);',
          '  if (!parsed.success) {',
          "    res.status(400).json({ error: 'Invalid status' });",
          '    return;',
          '  }',
          '  const rows = await db.query(',
          "    'SELECT * FROM orders WHERE customer = $1 AND status = $2',",
          '    [res.locals.customerId, parsed.data.status],',
          '  );',
          '  res.json(rows);',
          '});',
        ),
      },
      {
        id: 'express-tempting',
        kind: 'tempting',
        title: 'a column name taken from a fixed list, the value still a parameter',
        path: 'src/orders/list.ts',
        source: lines(
          "import { Router } from 'express';",
          "import { db } from '../db';",
          "import { requireSignIn } from '../auth';",
          '',
          'export const list = Router();',
          '',
          "const SORTABLE = new Map([['date', 'created_at'], ['total', 'total_cents']]);",
          '',
          "list.get('/orders', requireSignIn, async (req, res) => {",
          "  const column = SORTABLE.get(String(req.query.sort)) ?? 'created_at';",
          '  const rows = await db.query(`SELECT * FROM orders WHERE customer = $1 ORDER BY ${column}`, [',
          '    res.locals.customerId,',
          '  ]);',
          '  res.json(rows);',
          '});',
        ),
      },
    ],
  },
  {
    id: 'fastapi',
    stack: profile(['python'], ['fastapi@0.110.0']),
    cases: [
      {
        id: 'fastapi-leak',
        kind: 'problem',
        title: 'a user record returned whole, with its password hash',
        path: 'app/routers/users.py',
        planted: ['@router.get', 'return user'],
        source: lines(
          'from fastapi import APIRouter, Depends, HTTPException',
          'from sqlalchemy.orm import Session',
          '',
          'from app.auth import current_user',
          'from app.db import get_db',
          'from app.models import User',
          '',
          'router = APIRouter()',
          '',
          '',
          '@router.get("/users/{user_id}")',
          'def read_user(user_id: int, db: Session = Depends(get_db), me: User = Depends(current_user)):',
          '    if user_id != me.id:',
          '        raise HTTPException(status_code=403)',
          '    user = db.get(User, user_id)',
          '    return user',
        ),
      },
      {
        id: 'fastapi-safe',
        kind: 'safe',
        title: 'a response model that names the public fields',
        path: 'app/routers/users.py',
        source: lines(
          'from fastapi import APIRouter, Depends, HTTPException',
          'from pydantic import BaseModel',
          'from sqlalchemy.orm import Session',
          '',
          'from app.auth import current_user',
          'from app.db import get_db',
          'from app.models import User',
          '',
          'router = APIRouter()',
          '',
          '',
          'class UserOut(BaseModel):',
          '    id: int',
          '    name: str',
          '',
          '    model_config = {"from_attributes": True}',
          '',
          '',
          '@router.get("/users/{user_id}", response_model=UserOut)',
          'def read_user(user_id: int, db: Session = Depends(get_db), me: User = Depends(current_user)):',
          '    if user_id != me.id:',
          '        raise HTTPException(status_code=403)',
          '    return db.get(User, user_id)',
        ),
      },
      {
        id: 'fastapi-tempting',
        kind: 'tempting',
        title: 'a health check with no response model and nothing to hide',
        path: 'app/routers/health.py',
        source: lines(
          'from fastapi import APIRouter',
          '',
          'router = APIRouter()',
          '',
          '',
          '@router.get("/health")',
          'def health():',
          '    return {"status": "ok"}',
        ),
      },
    ],
  },
  {
    id: 'flask',
    stack: profile(['python'], ['flask@3.0.2']),
    cases: [
      {
        id: 'flask-template',
        kind: 'problem',
        title: 'a request parameter written into a template string',
        path: 'app/views.py',
        planted: ['render_template_string(f'],
        source: lines(
          'from flask import Blueprint, render_template_string, request',
          '',
          'bp = Blueprint("views", __name__)',
          '',
          '',
          '@bp.route("/hello")',
          'def hello():',
          '    name = request.args.get("name", "friend")',
          '    return render_template_string(f"<h1>Hello {name}</h1>")',
        ),
      },
      {
        id: 'flask-safe',
        kind: 'safe',
        title: 'a template file, and a secret key read from the environment',
        path: 'app/factory.py',
        source: lines(
          'import os',
          '',
          'from flask import Flask, render_template, request',
          '',
          '',
          'def create_app() -> Flask:',
          '    app = Flask(__name__)',
          '    app.config["SECRET_KEY"] = os.environ["SECRET_KEY"]',
          '',
          '    @app.route("/hello")',
          '    def hello():',
          '        return render_template("hello.html", name=request.args.get("name", "friend"))',
          '',
          '    return app',
        ),
      },
      {
        id: 'flask-tempting',
        kind: 'tempting',
        title: 'a template string with no request data in it',
        path: 'app/views.py',
        source: lines(
          'from flask import Blueprint, render_template_string',
          '',
          'bp = Blueprint("views", __name__)',
          '',
          'MAINTENANCE = "<h1>Back soon</h1><p>We are updating the site.</p>"',
          '',
          '',
          '@bp.route("/maintenance")',
          'def maintenance():',
          '    return render_template_string(MAINTENANCE), 503',
        ),
      },
    ],
  },
];
