import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearToolchains } from '../../../../../src/extractors/contracts/toolchain.js';
import { memoryRepo } from '../../../../../src/extractors/core/memory-repo.js';
import { runExtractors } from '../../../../../src/extractors/core/pipeline.js';
import { PackRegistry } from '../../../../../src/extractors/core/registry.js';
import { detectRepoStack } from '../../../../../src/extractors/detect/detect.js';
import { pythonPack } from '../../../../../src/extractors/languages/python/pack.js';
import { installToolchains } from '../../../../../src/extractors/toolchains/index.js';
import { findPython } from '../../../../helpers/python.js';

const python = findPython();

async function scan(files: Record<string, string>) {
  const repo = memoryRepo(
    new Map(Object.entries({ 'requirements.txt': 'psycopg\nsqlalchemy\n', ...files })),
  );
  const registry = new PackRegistry().register(pythonPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['db-schema']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}

describe.skipIf(python === undefined)('db-schema (Python queries)', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });

  it('reads strings, triple-quoted strings and f-strings, and marks an f-string possible', async () => {
    const result = await scan({
      'a.py': `cur.execute("SELECT id FROM users WHERE id = %s")
cur.execute("""
  INSERT INTO audit (who) VALUES (%(who)s)
""")
cur.execute(f"DELETE FROM sessions WHERE age > {days}")`,
    });
    expect(
      result.consumes
        .filter((c) => c.kind === 'db-table')
        .map((c) => `${c.reference.name} ${c.confidence}`),
    ).toEqual(['audit high', 'sessions possible', 'users high']);
  });

  it('skips a table that is a value, prose and other strings', async () => {
    const result = await scan({
      'a.py':
        'cur.execute(f"SELECT id FROM {table}")\nx = "Select an option from the list"\ny = 1\n',
    });
    expect(result.consumes).toEqual([]);
  });
});

describe.skipIf(python === undefined)('db-schema (Python models and migrations)', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });

  const names = (r: Awaited<ReturnType<typeof scan>>) => r.exposes.map((e) => e.name).sort();
  const sig = (r: Awaited<ReturnType<typeof scan>>, name: string) =>
    r.exposes.find((e) => e.name === name)?.signature;

  it('names Django tables after the app, from models.py or a models package', async () => {
    const result = await scan({
      'blog/models.py':
        'from django.db import models\nclass Post(models.Model):\n    title = models.CharField(max_length=5)\n',
      'shop/models/item.py':
        'from django.db import models\nclass Item(models.Model):\n    n = models.IntegerField(null=True)\n',
      'other/views.py':
        'from django.db import models\nclass Skipped(models.Model):\n    n = models.IntegerField()\n',
    });
    expect(names(result)).toEqual([
      'blog_post',
      'blog_post.id',
      'blog_post.title',
      'shop_item',
      'shop_item.id',
      'shop_item.n',
    ]);
    expect(sig(result, 'shop_item.n')).toMatchObject({ nullable: true });
  });

  it('turns a Django foreign key into a column with a reference, and skips many-to-many and abstract models', async () => {
    const result = await scan({
      'app/models.py': `from django.db import models
class A(models.Model):
    pass
class B(models.Model):
    a = models.ForeignKey('A', on_delete=models.CASCADE, null=True)
    many = models.ManyToManyField(A)
class Mixin(models.Model):
    class Meta:
        abstract = True`,
    });
    expect(names(result)).toEqual(['app_a', 'app_a.id', 'app_b', 'app_b.a_id', 'app_b.id']);
    expect(sig(result, 'app_b.a_id')).toMatchObject({ references: 'app_a.id', nullable: true });
  });

  it('reads SQLAlchemy 1.x columns and 2.0 annotations, and ignores classes without a table name', async () => {
    const result = await scan({
      'm.py': `from sqlalchemy import Column, Integer, String, ForeignKey
from sqlalchemy.orm import Mapped, mapped_column
class Old(Base):
    __tablename__ = 'old'
    id = Column(Integer, primary_key=True)
    name = Column(String(20), nullable=False)
    parent = Column(Integer, ForeignKey('old.id'))
class New(Base):
    __tablename__ = 'new'
    id: Mapped[int] = mapped_column(primary_key=True)
    note: Mapped[str | None]= mapped_column()
class NotATable:
    x = Column(Integer)`,
    });
    expect(names(result)).toEqual([
      'new',
      'new.id',
      'new.note',
      'old',
      'old.id',
      'old.name',
      'old.parent',
    ]);
    expect(sig(result, 'old.parent')).toMatchObject({ references: 'old.id', nullable: true });
    expect(sig(result, 'old.name')).toMatchObject({ type: 'string(20)', nullable: false });
    expect(sig(result, 'new.note')).toMatchObject({ nullable: true });
  });

  it('applies Alembic migrations by their revision chain, not by file name', async () => {
    const result = await scan({
      'versions/zzz_first.py': `revision = 'r1'
down_revision = None
def upgrade():
    op.create_table('t', sa.Column('a', sa.Integer(), nullable=False), sa.Column('b', sa.Integer()))
`,
      'versions/aaa_second.py': `revision = 'r2'
down_revision = 'r1'
def upgrade():
    op.drop_column('t', 'b')
    op.add_column('t', sa.Column('c', sa.Text()))
`,
    });
    expect(names(result)).toEqual(['t', 't.a', 't.c']);
  });

  it('lets the models replace what the migrations left, and ignores downgrade()', async () => {
    const result = await scan({
      'versions/a.py': `revision = 'r1'
down_revision = None
def upgrade():
    op.create_table('t', sa.Column('old', sa.Integer()))
def downgrade():
    op.drop_table('t')
`,
      'models.py': `class T(Base):
    __tablename__ = 't'
    id = Column(Integer, primary_key=True)`,
    });
    expect(names(result)).toEqual(['t', 't.id']);
  });
});

type Found = Awaited<ReturnType<typeof scan>>;
/** `kind name actions confidence` for the uses the ORM readers found. */
const orm = (r: Found) =>
  r.consumes
    .filter((c) => c.dialect === 'orm-queries')
    .map((c) => {
      const actions = [
        ...new Set(
          c.usages.flatMap(
            (u) => (u as { details?: { actions?: string[] } }).details?.actions ?? [],
          ),
        ),
      ]
        .sort()
        .join('/');
      return `${c.kind === 'db-table' ? 'table' : 'column'} ${c.reference.name} ${actions} ${c.confidence}`;
    })
    .sort();

const MODELS = `from django.db import models
class Author(models.Model):
    name = models.CharField(max_length=10)
    nick = models.CharField(max_length=10, db_column="nickname")
class Book(models.Model):
    title = models.CharField(max_length=10)
    author = models.ForeignKey(Author, on_delete=models.CASCADE)
class Meta2: pass
class Custom(models.Model):
    code = models.CharField(max_length=3, primary_key=True)
    class Meta:
        db_table = "legacy_custom"
class Base(models.Model):
    class Meta:
        abstract = True
`;

describe.skipIf(python === undefined)('db-schema (Django ORM queries)', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });
  const django = (views: string) =>
    scan({
      'requirements.txt': 'Django\npsycopg\n',
      'shop/__init__.py': '',
      'shop/models.py': MODELS,
      'shop/views.py': `from .models import Author, Book, Custom\nfrom django.db.models import F, Q\n${views}`,
    });

  it('reads filters with lookup suffixes, ordering and values, and the column a db_column renames', async () => {
    const result = await django(
      `Author.objects.filter(name__icontains="a", nick__in=["x"]).exclude(name="b").order_by("-nick").values_list("name")`,
    );
    expect(orm(result)).toEqual([
      'column shop_author.name select high',
      'column shop_author.nickname select high',
      'table shop_author select high',
    ]);
  });

  it('follows a relation across tables, and reads pk as the primary key column', async () => {
    const result = await django(
      `Book.objects.filter(author__nick="n", author__name__startswith="a").get(pk=1)`,
    );
    expect(orm(result)).toEqual([
      'column shop_author.name select high',
      'column shop_author.nickname select high',
      'column shop_book.author_id select high',
      'column shop_book.id select high',
      'table shop_author select high',
      'table shop_book select high',
    ]);
  });

  it('reads create, update, delete, get_or_create and update_or_create with their defaults', async () => {
    const result = await django(`Book.objects.create(title="a")
Book.objects.filter(title="a").update(title="b")
Book.objects.filter(title="b").delete()
Author.objects.get_or_create(name="n", defaults={"nick": "m"})
Author.objects.update_or_create(name="n", defaults={"nick": "k"})`);
    expect(orm(result)).toEqual([
      'column shop_author.name select high',
      'column shop_author.nickname insert/update high',
      'column shop_book.title insert/select/update high',
      'table shop_author insert/select/update high',
      'table shop_book delete/insert/update high',
    ]);
  });

  it('reads Q and F, bulk_create, and a constructor saved at once', async () => {
    const result =
      await django(`Author.objects.filter(Q(name="a") | ~Q(nick="b")).update(name=F("nick"))
Book.objects.bulk_create([Book(title="x"), Book(title="y")])
Author(name="n").save()`);
    expect(orm(result)).toEqual([
      'column shop_author.name insert/select/update high',
      'column shop_author.nickname select high',
      'column shop_book.title insert high',
      'table shop_author insert/update high',
      'table shop_book insert high',
    ]);
  });

  it('uses Meta.db_table, and does not read an abstract model, an unknown model or one that two apps share', async () => {
    const result = await scan({
      'requirements.txt': 'Django\npsycopg\n',
      'shop/__init__.py': '',
      'shop/models.py': MODELS,
      'other/__init__.py': '',
      'other/models.py': `from django.db import models\nclass Author(models.Model):\n    x = models.IntegerField()`,
      'shop/views.py': `from .models import Author, Custom, Base
Custom.objects.filter(code="a")
Author.objects.filter(name="n")
Base.objects.all()
Unknown.objects.filter(a=1)
Custom.objects.filter(nope="x")`,
    });
    expect(orm(result)).toEqual([
      'column legacy_custom.code select high',
      'table legacy_custom select high',
    ]);
  });
});

describe.skipIf(python === undefined)('db-schema (SQLAlchemy queries)', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });
  const MODEL = `import sqlalchemy as sa
from sqlalchemy import Column, Integer, String, Table, MetaData, delete, insert, select, update
from sqlalchemy.orm import declarative_base
Base = declarative_base()
class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)
    email = Column(String)
    shown = Column("name", String)
class Pet(Base):
    __tablename__ = "pets"
    id = Column(Integer, primary_key=True)
    owner = Column(Integer)
events = Table("events", MetaData(), Column("id", Integer), Column("kind", String))
`;
  const query = (code: string) => scan({ 'm.py': `${MODEL}\n${code}` });

  it('reads select, where and order_by, through an aliased sqlalchemy import, and a column named differently', async () => {
    const result = await query(`sa.select(User.shown).where(User.email == "x").order_by(User.id)`);
    expect(orm(result)).toEqual([
      'column users.email select high',
      'column users.id select high',
      'column users.name select high',
      'table users select high',
    ]);
  });

  it('reads insert, update and delete with their values, a dict or keywords', async () => {
    const result = await query(`insert(User).values({"email": "a"})
update(User).where(User.id == 1).values(shown="b")
delete(Pet).where(Pet.owner == 2)`);
    expect(orm(result)).toEqual([
      'column pets.owner select high',
      'column users.email insert high',
      'column users.id select high',
      'column users.name update high',
      'table pets delete high',
      'table users insert/update high',
    ]);
  });

  it('reads the query API: join, filter, filter_by, update on a query, and add with a constructor', async () => {
    const result =
      await query(`session.query(User).join(Pet, Pet.owner == User.id).filter(Pet.id > 1).all()
session.query(User).filter_by(email="x").first()
session.query(Pet).filter(Pet.id == 1).update({Pet.owner: 3})
session.add_all([User(email="a"), User(shown="b")])`);
    expect(orm(result)).toEqual([
      'column pets.id select high',
      'column pets.owner select/update high',
      'column users.email insert/select high',
      'column users.id select high',
      'column users.name insert high',
      'table pets select/update high',
      'table users insert/select high',
    ]);
  });

  it('reads the columns of a Core Table through .c', async () => {
    const result = await query(`select(events.c.kind).where(events.c["id"] == 1)`);
    expect(orm(result)).toEqual([
      'column events.id select high',
      'column events.kind select high',
      'table events select high',
    ]);
  });

  it('does not read a select that is not SQLAlchemy’s, a query on something that is not a model, or an unknown attribute', async () => {
    const result = await scan({
      'm.py': MODEL,
      'n.py': `from m import User
def select(x): return x
select(User.email)
other.query(Thing).filter(Thing.a == 1)
session.query(User).filter(User.nope == 1)`,
    });
    expect(orm(result)).toEqual(['table users select high']);
  });
});
