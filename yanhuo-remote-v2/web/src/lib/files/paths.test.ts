import { describe, expect, it } from 'vitest';
import {
  childPathFromSegments,
  isHostPathWithin,
  joinHostPath,
  parentHostPath,
  pathReferenceFor,
  relativeHostPath,
  workspaceRelativeSegments,
} from './paths';

describe('host path helpers', () => {
  it('joins and parents POSIX paths without losing the filesystem root', () => {
    expect(joinHostPath('/repo', 'src')).toBe('/repo/src');
    expect(joinHostPath('/', 'repo')).toBe('/repo');
    expect(parentHostPath('/repo/src/file.ts')).toBe('/repo/src');
    expect(parentHostPath('/repo')).toBe('/');
    expect(parentHostPath('/')).toBeNull();
  });

  it('joins and parents Windows drive paths', () => {
    expect(joinHostPath('D:\\repo', 'src')).toBe('D:\\repo\\src');
    expect(parentHostPath('D:\\repo\\src\\file.ts')).toBe('D:\\repo\\src');
    expect(parentHostPath('D:\\repo')).toBe('D:\\');
    expect(parentHostPath('D:\\')).toBeNull();
  });

  it('computes workspace-relative paths with Windows case-insensitive comparison', () => {
    expect(relativeHostPath('D:\\Repo\\Src\\A.ts', 'd:\\repo')).toBe('Src\\A.ts');
    expect(isHostPathWithin('D:\\repo2\\a.ts', 'D:\\repo')).toBe(false);
    expect(relativeHostPath('/repo/src/a.ts', '/repo')).toBe('src/a.ts');
    expect(relativeHostPath('/repo', '/repo')).toBe('');
    expect(relativeHostPath('/other', '/repo')).toBeNull();
  });

  it('builds breadcrumbs, child paths and composer references', () => {
    expect(workspaceRelativeSegments('/repo/src/a.ts', '/repo')).toEqual(['src', 'a.ts']);
    expect(childPathFromSegments('/repo', ['src', 'a.ts'], 1)).toBe('/repo/src');
    expect(pathReferenceFor('/repo/src/a.ts', '/repo')).toBe('@src/a.ts');
    expect(pathReferenceFor('D:\\repo\\src\\a.ts', 'D:\\repo')).toBe('@src/a.ts');
    expect(pathReferenceFor('/outside/a.ts', '/repo')).toBe('@/outside/a.ts');
  });
});
