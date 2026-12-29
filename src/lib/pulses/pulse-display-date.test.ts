import { articlePublishedDay } from '@/lib/imports/article-import'
import {
  comparePulsesByDisplayDate,
  pulseDisplayDate,
} from './pulse-display-date'

describe('pulseDisplayDate', () => {
  it('shows an imported post by the day it was published, in any time zone', () => {
    expect(
      pulseDisplayDate({
        createdAt: '2026-12-29T20:00:00.000Z',
        sourcePublishedAt: '2016-07-09',
      })
    ).toEqual({
      ms: Date.UTC(2016, 6, 9),
      label: 'Jul 9, 2016',
      isPublished: true,
    })
  })

  it('reads the GMT time the WordPress import writes, with or without a zone', () => {
    const expected = Date.UTC(2016, 6, 10, 1, 15)
    for (const value of [
      '2016-07-10T01:15:00Z',
      '2016-07-10T01:15:00',
      '2016-07-10 01:15:00',
      '2016-07-10T01:15:00.000+00:00',
    ]) {
      const date = pulseDisplayDate({
        createdAt: '2026-12-29T20:00:00.000Z',
        sourcePublishedAt: value,
      })
      expect(date).toMatchObject({
        ms: expected,
        label: 'Jul 10, 2016',
        isPublished: true,
      })
    }
  })

  it('uses createdAt for an ordinary pulse and for an unreadable published date', () => {
    const createdAt = '2026-11-03T12:00:00.000Z'
    for (const sourcePublishedAt of [
      undefined,
      null,
      '',
      'Spring 2019',
      '2016',
    ]) {
      expect(pulseDisplayDate({ createdAt, sourcePublishedAt })).toMatchObject({
        ms: new Date(createdAt).getTime(),
        isPublished: false,
      })
    }
  })
})

describe('comparePulsesByDisplayDate', () => {
  it('orders imported posts by published date among ordinary pulses, newest first', () => {
    // Imported in one job, newest post first: createdAt runs the wrong way.
    const pulses = [
      {
        id: 'post-2016',
        createdAt: '2026-12-29T10:00:01Z',
        sourcePublishedAt: '2016-07-09',
      },
      {
        id: 'post-2011',
        createdAt: '2026-12-29T10:00:02Z',
        sourcePublishedAt: '2011-05-02',
      },
      { id: 'goal-new', createdAt: '2026-12-20T09:00:00Z' },
      {
        id: 'post-2024',
        createdAt: '2026-12-29T10:00:00Z',
        sourcePublishedAt: '2024-03-05T09:30:00Z',
      },
      {
        id: 'story-2020',
        createdAt: '2020-01-15T09:00:00Z',
        sourcePublishedAt: null,
      },
      { id: 'broken', createdAt: 'not a date' },
    ]
    expect(
      [...pulses].sort(comparePulsesByDisplayDate).map((pulse) => pulse.id)
    ).toEqual([
      'goal-new',
      'post-2024',
      'story-2020',
      'post-2016',
      'post-2011',
      'broken',
    ])
  })

  it('settles posts of one day by createdAt, whatever order they arrive in', () => {
    const early = {
      id: 'a',
      createdAt: '2026-12-29T10:00:00Z',
      sourcePublishedAt: '2016-07-09',
    }
    const late = {
      id: 'b',
      createdAt: '2026-12-29T10:00:05Z',
      sourcePublishedAt: '2016-07-09',
    }
    expect([early, late].sort(comparePulsesByDisplayDate)).toEqual([
      late,
      early,
    ])
    expect([late, early].sort(comparePulsesByDisplayDate)).toEqual([
      late,
      early,
    ])
  })

  it('never sorts an ordinary pulse by its `time`', () => {
    // A goal due in 2030, created today, stays where its createdAt puts it.
    const goal = { createdAt: '2026-12-01T00:00:00Z', time: '2030-01-01' }
    const post = {
      createdAt: '2026-12-29T00:00:00Z',
      sourcePublishedAt: '2027-01-01',
    }
    expect([goal, post].sort(comparePulsesByDisplayDate)).toEqual([post, goal])
  })
})

describe('articlePublishedDay', () => {
  it('gives the calendar day for a resource row and nothing otherwise', () => {
    expect(
      articlePublishedDay({ date: '2016-07-09', pulseType: 'ResourcePulse' })
    ).toBe('2016-07-09')
    expect(
      articlePublishedDay({ date: 'July 9, 2016', pulseType: 'ResourcePulse' })
    ).toBe('2016-07-09')
    expect(
      articlePublishedDay({ date: 'Spring 2019', pulseType: 'ResourcePulse' })
    ).toBeNull()
    expect(
      articlePublishedDay({ date: '', pulseType: 'ResourcePulse' })
    ).toBeNull()
    // `time` on a goal can be a deadline: it never becomes a published date.
    expect(
      articlePublishedDay({ date: '2030-01-01', pulseType: 'GoalPulse' })
    ).toBeNull()
    expect(
      articlePublishedDay({ date: '2016-07-09', pulseType: 'StoryPulse' })
    ).toBeNull()
  })
})
