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
  const repo = memoryRepo(new Map(Object.entries({ 'requirements.txt': 'requests\n', ...files })));
  const registry = new PackRegistry().register(pythonPack);
  const { profile } = await detectRepoStack(repo, {
    availableExtractors: new Set(['python-modules']),
    registry,
  });
  return runExtractors({ repoId: 'repo', repo, profile, registry });
}
type Result = Awaited<ReturnType<typeof scan>>;
const offered = (r: Result) => r.exposes.map((e) => `${e.exposedVia ?? ''}#${e.name}`).sort();
const used = (r: Result) =>
  r.consumes.map((c) => `${c.reference.specifier}#${c.reference.name}`).sort();
const sig = (r: Result, name: string) =>
  r.exposes.find((e) => e.name === name)?.signature as Record<string, unknown> | undefined;

describe.skipIf(python === undefined)('python-modules', () => {
  let toolchains: ReturnType<typeof installToolchains>;
  beforeAll(() => {
    toolchains = installToolchains({ python: { python: python?.bin ?? 'python3' } });
  });
  afterAll(async () => {
    await toolchains.close();
    clearToolchains();
  });

  it('offers public names, and only those in __all__ when it is set', async () => {
    const result = await scan({
      'pkg/__init__.py': '',
      'pkg/a.py': 'def one(): ...\ndef _two(): ...\nclass Three: ...',
      'pkg/b.py': '__all__ = ["only"]\ndef only(): ...\ndef other(): ...',
    });
    expect(offered(result)).toEqual([
      'python:pkg.a#Three',
      'python:pkg.a#one',
      'python:pkg.b#only',
    ]);
  });

  it('names modules from the src folder when the project has one, and leaves private modules, tests and tools out', async () => {
    const result = await scan({
      'src/lib/__init__.py': '',
      'src/lib/core.py': 'def run(): ...',
      'src/lib/_impl.py': 'def hidden(): ...',
      'tests/test_core.py': 'def test_run(): ...',
      'setup.py': 'def build(): ...',
      'conftest.py': 'def fixture(): ...',
    });
    expect(offered(result)).toEqual(['python:lib.core#run']);
  });

  it('presents re-exports of an __init__ under the package, following the chain to the definition', async () => {
    const result = await scan({
      'pkg/__init__.py': 'from .api import call\nfrom .api import _skip',
      'pkg/api/__init__.py': 'from .impl import call',
      'pkg/api/impl.py': 'def call(x): ...\ndef _skip(): ...',
    });
    expect(offered(result)).toEqual([
      'python:pkg#call',
      'python:pkg.api#call',
      'python:pkg.api.impl#call',
    ]);
    const original = result.exposes.find((e) => e.exposedVia === 'python:pkg.api.impl');
    const reexport = result.exposes.find((e) => e.exposedVia === 'python:pkg');
    expect(reexport?.location).toEqual(original?.location);
  });

  it('does not treat an import in an ordinary module as a re-export', async () => {
    const result = await scan({
      'pkg/__init__.py': '',
      'pkg/a.py': 'def f(): ...',
      'pkg/b.py': 'from .a import f\ndef g(): ...',
    });
    expect(offered(result)).toEqual(['python:pkg.a#f', 'python:pkg.b#g']);
  });

  it('reads how parameters may be passed, with defaults and annotations', async () => {
    const result = await scan({
      'm.py': 'async def f(a, /, b: int = 1, *rest, key: str, flag=None, **extra) -> bool: ...',
    });
    expect(sig(result, 'f')).toMatchObject({ async: true, returns: 'bool' });
    expect(
      (sig(result, 'f')?.['params'] as { name: string; kind: string; optional: boolean }[]).map(
        (p) => `${p.name}:${p.kind}:${String(p.optional)}`,
      ),
    ).toEqual([
      'a:positional-only:false',
      'b:positional:true',
      'rest:var-positional:true',
      'key:keyword-only:false',
      'flag:keyword-only:true',
      'extra:var-keyword:true',
    ]);
  });

  it('reads data classes, Pydantic models and TypedDicts from their annotations', async () => {
    const result = await scan({
      'm.py': `from dataclasses import dataclass, field
from typing import TypedDict
from pydantic import BaseModel, Field
@dataclass
class D:
    a: int
    b: str = "x"
    c: list = field(default_factory=list)
class P(BaseModel):
    n: int
    m: int = Field(3)
class T(TypedDict):
    x: int
class Plain:
    def __init__(self, q, r=1): ...
    def go(self, z): ...
    def _no(self): ...`,
    });
    const required = (name: string) =>
      (sig(result, name)?.['constructor'] as { name: string; optional: boolean }[]).map(
        (p) => `${p.name}${p.optional ? '?' : ''}`,
      );
    expect(required('D')).toEqual(['a', 'b?', 'c?']);
    expect(required('P')).toEqual(['n', 'm?']);
    expect(result.exposes.find((e) => e.name === 'T')?.kind).toBe('type');
    expect(required('Plain')).toEqual(['q', 'r?']);
    expect((sig(result, 'Plain')?.['members'] as { name: string }[]).map((m) => m.name)).toEqual([
      'go',
    ]);
  });

  it('records outside imports only: not the standard library, not the project, not relative', async () => {
    const result = await scan({
      'pkg/__init__.py': '',
      'pkg/a.py': `import os
import json as j
import numpy as np
from collections import OrderedDict
from pkg.b import thing
from . import b
from .b import other
from requests import get, Session
import yaml.parser`,
    });
    expect(used(result)).toEqual(['requests#Session', 'requests#get']);
  });

  it('turns attribute uses of a module imported whole into uses of its members, with the way calls pass arguments', async () => {
    const result = await scan({
      'a.py': `import yaml
import requests as rq
yaml.safe_load(text, Loader=Safe)
rq.get("u", timeout=1)
rq.get("u")
x = rq.codes`,
    });
    expect(used(result)).toEqual(['requests#codes', 'requests#get', 'yaml#safe_load']);
    const get = result.consumes.find((c) => c.reference.name === 'get');
    expect(get?.usages.map((u) => u.details)).toEqual([
      { positional: 1, keywords: ['timeout'] },
      { positional: 1, keywords: [] },
    ]);
  });

  it('survives a file with a syntax error', async () => {
    const result = await scan({
      'pkg/__init__.py': '',
      'pkg/bad.py': 'def broken(:\n',
      'pkg/ok.py': 'def fine(): ...',
    });
    expect(result.runs[0]?.status).toBe('ok');
    expect(offered(result)).toContain('python:pkg.ok#fine');
  });
});
