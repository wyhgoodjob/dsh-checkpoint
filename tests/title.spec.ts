/**
 * Unit test for the fork title suffix: the source conversation counts as V1, so
 * the first fork is `- V2` and rewinding a `- V2` conversation yields `- V3`.
 */

import { describe, expect, it } from 'vitest'
import { versionedTitle } from '../src/title.ts'

describe('versionedTitle', () => {
  it('starts at V2 when the title carries no version', () => {
    expect(versionedTitle('Fix login redirect')).toBe('Fix login redirect - V2')
  })

  it('increments an existing version', () => {
    expect(versionedTitle('Fix login redirect - V2')).toBe('Fix login redirect - V3')
    expect(versionedTitle('Fix login redirect - V10')).toBe('Fix login redirect - V11')
  })

  it('trims surrounding whitespace and keeps inner spacing', () => {
    expect(versionedTitle('  spaced  title  ')).toBe('spaced  title - V2')
    expect(versionedTitle('title  -  V4')).toBe('title - V5')
  })

  it('leaves a number that is not a version suffix intact', () => {
    expect(versionedTitle('Retry 3 times')).toBe('Retry 3 times - V2')
    expect(versionedTitle('v2 migration - notes')).toBe('v2 migration - notes - V2')
  })
})
