// Video Stats (Forge #180): link parsing, ISO durations, VideoRepository (add, link, time spent,
// suggestions, groups, notes, refresh + daily history, summary) and the YouTube Data API reader
// against a fake fetch (no network).
//   npm run test:videos
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  TaskRepository,
  TimeRepository,
  VideoRepository,
  YouTubeApiError,
  checkYouTubeKey,
  describeCorrelation,
  fetchYouTubeStats,
  formatCompact,
  openDatabase,
  parseIsoDuration,
  parseYouTubeVideoId,
  pearson,
  verifyYouTubeKey,
  videoTitleScore,
  type YouTubeFetch,
  type YouTubeStatsResult
} from '../src/shared/db/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'forge-desk-videos-'))
const KEY = 'AIzaSyFAKEkey_1234567890abcdefghijklmn'

try {
  // ---------- pure helpers ----------
  {
    const id = 'dQw4w9WgXcQ'
    for (const s of [
      id,
      `https://www.youtube.com/watch?v=${id}`,
      `https://youtube.com/watch?feature=share&v=${id}&t=42s`,
      `youtu.be/${id}?si=abc`,
      `https://m.youtube.com/watch?v=${id}`,
      `https://www.youtube.com/shorts/${id}`,
      `https://www.youtube.com/live/${id}?feature=x`,
      `https://www.youtube.com/embed/${id}`,
      `https://music.youtube.com/watch?v=${id}`
    ]) {
      assert.equal(parseYouTubeVideoId(s), id, s)
    }
    for (const s of ['', 'hello', 'https://vimeo.com/123', 'https://www.youtube.com/@MatchewXD', 'https://youtube.com/watch?v=short']) {
      assert.equal(parseYouTubeVideoId(s), null, s)
    }
    assert.equal(parseIsoDuration('PT1H2M3S'), 3723)
    assert.equal(parseIsoDuration('PT15M'), 900)
    assert.equal(parseIsoDuration('P1DT1S'), 86401)
    assert.equal(parseIsoDuration('PT0S'), 0)
    assert.equal(parseIsoDuration('P'), null)
    assert.equal(parseIsoDuration('garbage'), null)
    assert.equal(formatCompact(1234), '1.2K')
    assert.equal(formatCompact(45_000), '45K')
    assert.equal(formatCompact(2_500_000), '2.5M')
    assert.equal(formatCompact(null), '–')
    assert.equal(pearson([1, 2], [1, 2]), null)
    assert.ok(Math.abs(pearson([1, 2, 3], [2, 4, 6])! - 1) < 1e-9)
    assert.ok(Math.abs(pearson([1, 2, 3], [3, 2, 1])! + 1) < 1e-9)
    assert.match(describeCorrelation(0.8), /strong positive/)
    assert.match(describeCorrelation(null), /not enough/)
    assert.equal(videoTitleScore('Arc Raiders: DPS Guide', 'Arc Raiders: DPS Guide'), 1)
    assert.ok(videoTitleScore('Arc Raiders DPS Guide - Best Weapons Ranked!', 'Arc Raiders: DPS Guide') >= 0.9)
    assert.ok(videoTitleScore('How Together Forge Wins', 'Arc Raiders: DPS Guide') < 0.5)
    assert.equal(checkYouTubeKey(`  ${KEY} `), KEY)
    assert.throws(() => checkYouTubeKey('nope'), YouTubeApiError)
  }

  // ---------- YouTube Data API reader (fake fetch) ----------
  const calls: string[] = []
  const known: Record<string, { title: string; channel: string; views: string; likes?: string; comments: string; dur: string; published: string }> = {
    aaaaaaaaaa1: { title: 'Arc Raiders: DPS Guide', channel: 'MatchewXD Game Guides', views: '120000', likes: '4800', comments: '310', dur: 'PT14M5S', published: '2026-10-01T15:00:00Z' },
    aaaaaaaaaa2: { title: 'How Together Forge Wins', channel: 'Together Forge', views: '900', likes: '90', comments: '12', dur: 'PT8M', published: '2026-11-01T15:00:00Z' },
    aaaaaaaaaa3: { title: 'Quick Tips', channel: 'MatchewXD Game Guides', views: '5000', comments: '3', dur: 'PT59S', published: '2026-11-10T15:00:00Z' }
  }
  let mode: 'ok' | 'quota' | 'badkey' | 'offline' | 'disabled' = 'ok'
  const fakeFetch: YouTubeFetch = async (url) => {
    calls.push(url)
    const u = new URL(url)
    assert.equal(u.origin + u.pathname, 'https://www.googleapis.com/youtube/v3/videos', 'only the videos endpoint')
    if (mode === 'offline') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    const error = (status: number, reason: string, message: string) => ({
      ok: false,
      status,
      json: async () => ({ error: { code: status, message, errors: [{ reason }] } })
    })
    if (mode === 'quota') return error(403, 'quotaExceeded', 'The request cannot be completed because you have exceeded your quota.')
    if (mode === 'disabled') return error(403, 'accessNotConfigured', 'YouTube Data API v3 has not been used in project 123')
    if (mode === 'badkey' || u.searchParams.get('key') !== KEY) return error(400, 'keyInvalid', `API key not valid: ${u.searchParams.get('key')}`)
    const ids = (u.searchParams.get('id') ?? '').split(',')
    assert.ok(ids.length <= 50, 'at most 50 ids per call')
    const items = ids
      .filter((id) => known[id] || id === 'dQw4w9WgXcQ')
      .map((id) => {
        const k = known[id]
        if (!k) return { id }
        return {
          id,
          snippet: { title: k.title, channelId: 'UC' + k.channel.length, channelTitle: k.channel, publishedAt: k.published, thumbnails: { medium: { url: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` } } },
          contentDetails: { duration: k.dur },
          statistics: { viewCount: k.views, ...(k.likes ? { likeCount: k.likes } : {}), commentCount: k.comments }
        }
      })
    return { ok: true, status: 200, json: async () => ({ items }) }
  }

  {
    await verifyYouTubeKey(KEY, fakeFetch)
    const res = await fetchYouTubeStats(KEY, ['aaaaaaaaaa1', 'aaaaaaaaaa3', 'zzzzzzzzzzz', 'aaaaaaaaaa1'], fakeFetch)
    assert.deepEqual(res.missing, ['zzzzzzzzzzz'])
    const v1 = res.videos.find((v) => v.videoId === 'aaaaaaaaaa1')!
    assert.deepEqual([v1.views, v1.likes, v1.comments, v1.durationSeconds, v1.channelTitle], [120000, 4800, 310, 845, 'MatchewXD Game Guides'])
    assert.equal(v1.publishedAt, '2026-10-01T15:00:00.000Z')
    assert.equal(res.videos.find((v) => v.videoId === 'aaaaaaaaaa3')!.likes, null, 'hidden likes stay null')
    // Batches of 50
    calls.length = 0
    const many = Array.from({ length: 120 }, (_, i) => `x${String(i).padStart(10, '0')}`)
    const big = await fetchYouTubeStats(KEY, many, fakeFetch)
    assert.equal(calls.length, 3)
    assert.equal(big.missing.length, 120)
    // Errors: kinds, and never the key
    const expectErr = async (m: typeof mode, kind: string, key = KEY): Promise<void> => {
      mode = m
      await assert.rejects(fetchYouTubeStats(key, ['aaaaaaaaaa1'], fakeFetch), (e: unknown) => {
        assert.ok(e instanceof YouTubeApiError, m)
        assert.equal(e.kind, kind, m)
        assert.ok(!e.message.includes(key), `${m}: no key in the message`)
        return true
      })
      mode = 'ok'
    }
    await expectErr('quota', 'quota')
    await expectErr('badkey', 'auth')
    await expectErr('disabled', 'auth')
    await expectErr('offline', 'network')
    await expectErr('ok', 'auth', 'AIzaSyWRONGkey_000000000000000000000000')
  }

  // ---------- VideoRepository ----------
  {
    const db = openDatabase(join(dir, 'videos.db'))
    const tasks = new TaskRepository(db)
    const time = new TimeRepository(db)
    const videos = new VideoRepository(db)

    const vision = tasks.createTask({ title: 'Together Forge' })
    const project = tasks.createTask({ parentId: vision.id, title: 'TF Videos' })
    const milestone = tasks.createTask({ parentId: project.id, title: 'How Together Forge Wins' })
    const sub = tasks.createTask({ parentId: milestone.id, title: 'Edit' })

    // Clockify-style categories with time
    const arc = time.createCategory({ client: 'MatchewXD Game Guides', name: 'Arc Raiders: DPS Guide' })
    const other = time.createCategory({ client: 'MatchewXD Game Guides', name: 'Some Other Video' })
    const add = (h0: string, h1: string, input: { taskId?: number; categoryId?: number }): void => {
      time.addEntry({ ...input, startedAt: `2026-11-0${h0}`, endedAt: `2026-11-0${h1}` })
    }
    add('2T10:00:00Z', '2T20:00:00Z', { categoryId: arc.id }) // 10 h
    add('3T10:00:00Z', '3T12:00:00Z', { categoryId: arc.id }) // 2 h
    add('4T10:00:00Z', '4T11:00:00Z', { taskId: milestone.id }) // 1 h on the milestone
    add('4T12:00:00Z', '4T14:00:00Z', { taskId: sub.id }) // 2 h under it
    add('5T10:00:00Z', '5T13:00:00Z', { categoryId: other.id }) // 3 h, unrelated

    const r = videos.add([
      'https://www.youtube.com/watch?v=aaaaaaaaaa1\nhttps://youtu.be/aaaaaaaaaa2',
      '',
      'not a link',
      'aaaaaaaaaa1',
      'aaaaaaaaaa3'
    ])
    assert.equal(r.added.length, 3)
    assert.deepEqual(r.existing, ['aaaaaaaaaa1'])
    assert.deepEqual(r.invalid, ['not', 'a', 'link'])
    const [v1, v2, v3] = r.added
    assert.equal(v1.url, 'https://www.youtube.com/watch?v=aaaaaaaaaa1')
    assert.equal(v1.title, '')
    assert.equal(v1.group, 'Unsorted')
    assert.equal(v1.suggestion, null, 'no title yet, no suggestion')
    assert.throws(() => videos.add(['aaaaaaaaaa9'], { categoryId: 9999 }), /not found/)

    // Refresh: all three are due; v3 isn't returned by a broken fetch -> error recorded, nothing thrown
    const now = new Date('2026-11-19T18:00:00Z')
    assert.equal(videos.dueForRefresh(now).length, 3)
    const failed = await videos.refresh(async () => {
      throw new YouTubeApiError('quota', 'quota used up')
    }, { now })
    assert.deepEqual([failed.ran, failed.error], [true, 'quota used up'])
    assert.equal(videos.list({}, now).lastRefreshError, 'quota used up')

    const fetchStats = (ids: string[]): Promise<YouTubeStatsResult> => fetchYouTubeStats(KEY, ids, fakeFetch)
    const ok = await videos.refresh(fetchStats, { now })
    assert.deepEqual([ok.updated, ok.missing, ok.error], [3, [], null])
    assert.equal(videos.list({}, now).lastRefreshError, null)
    assert.equal(videos.dueForRefresh(now).length, 0, 'nothing due right after a refresh')
    assert.equal((await videos.refresh(fetchStats, { now })).ran, false)
    assert.equal(videos.dueForRefresh(new Date(now.getTime() + 25 * 3_600_000)).length, 3, 'due again after a day')

    let list = videos.list({}, now)
    let a = list.videos.find((v) => v.id === v1.id)!
    assert.equal(a.title, 'Arc Raiders: DPS Guide')
    assert.equal(a.group, 'MatchewXD Game Guides', 'channel title until a category is linked')
    assert.equal(a.daysSincePublish, 49)
    assert.equal(a.likesPer1k, 40)
    assert.equal(a.trackedSeconds, 0)
    assert.equal(a.viewsPerHour, null)
    assert.deepEqual(a.suggestion && [a.suggestion.categoryId, a.suggestion.label], [arc.id, 'MatchewXD Game Guides › Arc Raiders: DPS Guide'])
    assert.deepEqual(list.groups, ['MatchewXD Game Guides', 'Together Forge'])

    // Link: category -> its time
    a = videos.update(v1.id, { categoryId: a.suggestion!.categoryId }, now)
    assert.equal(a.trackedSeconds, 12 * 3600)
    assert.equal(a.viewsPerHour, 10000)
    assert.equal(a.suggestion, null)
    assert.equal(a.categoryLabel, 'MatchewXD Game Guides › Arc Raiders: DPS Guide')
    // A category already used isn't suggested for another video
    assert.equal(videos.get(v3.id, now)!.suggestion, null)

    // Link: item -> its subtree's time (1 h + 2 h)
    let b = videos.update(v2.id, { taskId: milestone.id }, now)
    assert.equal(b.trackedSeconds, 3 * 3600)
    assert.deepEqual([b.taskTitle, b.taskPath], ['How Together Forge Wins', ['Together Forge', 'TF Videos']])
    assert.equal(b.group, 'Together Forge')
    // Item + category: an entry of the category that is linked to the item counts once
    time.updateCategory(arc.id, { taskId: sub.id })
    a = videos.update(v1.id, { taskId: milestone.id }, now)
    assert.equal(a.trackedSeconds, (12 + 3) * 3600, 'category time (also under the item now) counted once')
    time.updateCategory(arc.id, { taskId: null })
    a = videos.update(v1.id, { taskId: null }, now)
    assert.equal(a.trackedSeconds, 12 * 3600)
    // Unlink
    b = videos.update(v2.id, { taskId: null }, now)
    assert.equal(b.trackedSeconds, 0)
    b = videos.update(v2.id, { taskId: milestone.id }, now)
    assert.throws(() => videos.update(v2.id, { taskId: 99999 }), /not found/)
    assert.throws(() => videos.update(v2.id, { categoryId: 99999 }), /not found/)

    // Notes
    const n = videos.update(v1.id, { concept: '  Tier list of every weapon ', thumbnailIdea: 'Big red DPS number', notes: 'Posted on a Friday' }, now)
    assert.deepEqual([n.concept, n.thumbnailIdea, n.notes], ['Tier list of every weapon', 'Big red DPS number', 'Posted on a Friday'])
    assert.equal(videos.update(v1.id, { notes: 'Changed' }, now).concept, 'Tier list of every weapon', 'other fields kept')
    assert.throws(() => videos.update(v1.id, { notes: 'x'.repeat(6000) }), /at most/)

    // Group filter + summary
    list = videos.list({}, now)
    assert.deepEqual(list.videos.map((v) => v.id), [v1.id, v2.id, v3.id], 'most views per hour first')
    assert.equal(list.summary.withTimeAndViews, 2)
    assert.equal(list.summary.totalSeconds, 15 * 3600)
    assert.equal(list.summary.logCorrelation, null, 'fewer than 3 videos with both')
    assert.equal(list.summary.viewsPerHour, (120000 + 900) / 15)
    const guides = videos.list({ group: 'MatchewXD Game Guides' }, now)
    assert.deepEqual(guides.videos.map((v) => v.id), [v1.id, v3.id])
    assert.deepEqual(guides.groups, list.groups, 'groups list stays complete when filtered')

    // History: one row per local day, the latest fetch of the day wins
    known.aaaaaaaaaa1.views = '125000'
    await videos.refresh(fetchStats, { now: new Date(now.getTime() + 60_000), force: true })
    assert.equal(videos.history(v1.id).length, 1)
    assert.equal(videos.history(v1.id)[0].views, 125000)
    known.aaaaaaaaaa1.views = '130000'
    await videos.refresh(fetchStats, { now: new Date(now.getTime() + 2 * 86_400_000) })
    const h = videos.history(v1.id)
    assert.equal(h.length, 2)
    assert.deepEqual(h.map((p) => p.views), [125000, 130000])
    assert.ok(h[0].day < h[1].day)

    // A video YouTube doesn't return: error on the row, counted as checked
    const gone = videos.add(['zzzzzzzzzzz']).added[0]
    const res = await videos.refresh(fetchStats, { now: new Date(now.getTime() + 2 * 86_400_000 + 60_000) })
    assert.deepEqual(res.missing, ['zzzzzzzzzzz'])
    assert.match(videos.get(gone.id)!.lastError ?? '', /deleted, private/)
    assert.equal(videos.dueForRefresh(new Date(now.getTime() + 2 * 86_400_000 + 120_000)).length, 0)

    // Deleting the item / category unlinks; removing a video drops its history, not the time entries
    tasks.deleteTask(milestone.id)
    assert.equal(videos.get(v2.id)!.taskId, null)
    const entriesBefore = time.listEntries().length
    videos.remove(v1.id)
    assert.equal(videos.get(v1.id), null)
    assert.equal((db.prepare('SELECT count(*) AS n FROM video_stats_history WHERE video_id = ?').get(v1.id) as { n: number }).n, 0)
    assert.equal(time.listEntries().length, entriesBefore)
    assert.throws(() => videos.remove(v1.id), /not found/)
    db.close()
  }

  console.log('videos smoke test: OK')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
